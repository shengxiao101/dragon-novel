/**
 * P6 卷纲草案的**内部实现包聚合入口**（对应 `story_bible/_draft_parts/__init__.py`）。
 *
 * Python 源包用星号转发把三个子模块的公开名聚合到包层，便于外壳
 * （`volume_outline_draft.py`）一行导入；本文件是它的 JS 等价物：**只做转发**，
 * 不含任何算法。命令层（`commands/phase-draft.js` 等）与测试都从这里按名取用。
 *
 * 模块分工（与源包一致）：
 *
 * - `./draft-parts.js` —— 只读取数：阶段输入、漂移复核、单元/章节进度、字段完整性、
 *   质量审计；草案确认错误也定义在那里。**只读**，不写任何文件。
 * - `./draft-build.js` —— 组装草案包：门禁判定、提案字段、审阅问题、预设提示词包、
 *   草案摘要（`plan_digest`）。
 * - `./draft-plan.js` —— 草案包 → pending 变更计划。
 *
 * `./draft-build.js` 由同一轮的另一分区交付。为避免"兄弟模块少一个导出"把整个入口
 * 变成**不可加载**（只读层的调用方如 `characterPreparation` 会被无辜牵连），这里对它的
 * 三个公开入口改用惰性转发 + **按名自检**：真被调用时若缺少入口，抛出带确切模块名与
 * 导出名的接线错误，而不是静默返回编造结果。
 *
 * 本入口只转发稳定公开契约。读取层另外导出的共享辅助函数供组装层内部使用，
 * 不作为工具或CLI入口；组装与来源重枚举共用读取实现。
 *
 * @module story-bible/draft-parts/index
 */

import { createRequire } from 'node:module'

/**
 * 为什么 `p6SourcePaths` 也必须在这里转发。
 *
 * 它是 P6 来源枚举的**唯一**入口（`./draft-parts.js` 的说明），而 `../p-phases.js` 的
 * `reselectSourcePaths` 要按选择规则**重新枚举** P6 的来源范围：来源快照的路径集合比较
 * （新增 / 删除 / 重命名）全靠它。本入口不转发时，`p-phases` 按名取不到实现 → 退化为
 * `null` → 只核旧清单 → **审阅之后新增的来源在确认当刻检测不出来**。
 *
 * 与 `chapterBatchAnswers` / `packetDigest` 同一先例：源包的星号转发会把子模块里的名字
 * 带到包层，端口层按名取用；这两个私有入口因此已在此显式转发。它们与本名一样**不进**
 * `__ALL__`（`__ALL__` 逐名对应源 `__init__.py` 的 `__all__`，不含私有入口）。
 */
export { DraftConfirmationError, characterPreparation, p6SourcePaths, volumeName } from './draft-parts.js'
export { buildChangePlan, requireCurrentSourceSnapshot } from './draft-plan.js'

/** 惰性同步加载器，供同轮其它分区尚未落盘的兄弟模块使用。 */
const requireFromHere = createRequire(import.meta.url)

/** `./draft-build.js` 的模块命名空间（首次使用时加载并记忆化）。 */
let draftBuildLayer = null

/**
 * 取 `./draft-build.js` 里的一个入口（记忆化）。
 *
 * 同时接受 camelCase（移植契约 §2 的规则）与源拼写两种导出名，避免两侧命名口径不同时
 * 静默接线失败。用 `node:module` 的同步加载器而不是静态 import：静态导入会把"兄弟模块
 * 缺失"放大成整个入口不可加载；这与 `change-plans.js` 处理 `p-phases.js` 是同一套做法。
 *
 * 副作用的边界：只在**第一次调用**时加载并缓存模块；之后纯查表，幂等。
 * @param {string} camel - camelCase 名（如 `buildDraft`）。
 * @param {string} snake - 源拼写名（如 `build_draft`）。
 * @returns {Function} 对应实现（调用时直通）。
 * @throws {Error} `./draft-build.js` 尚未落盘，或缺少该入口导出时（接线故障，不是用户错误）。
 */
function draftBuildExport(camel, snake) {
  if (draftBuildLayer === null) {
    try {
      draftBuildLayer = requireFromHere('./draft-build.js')
    } catch (error) {
      throw new Error(`依赖缺失：./draft-build.js 无法加载（${error?.message ?? error}）`)
    }
  }
  const value = draftBuildLayer?.[camel] !== undefined ? draftBuildLayer[camel] : draftBuildLayer?.[snake]
  if (typeof value !== 'function') throw new Error(`依赖缺少导出：./draft-build.js 的 ${camel}`)
  return value
}

/**
 * 组装 P6 卷纲草案包（对应源包转发的 `build_draft`）。
 *
 * 入参与返回值与 `./draft-build.js` 的 `buildDraft` **完全一致**：本函数不加工、不改写，
 * 只做名字转发与接线自检（参数用 `...args` 透传，保持源实现的任意关键字组合）。
 * @param {...unknown} args - 直通 `buildDraft` 的全部实参。
 * @returns {unknown} `buildDraft` 的返回值（草案包对象）。
 * @throws {Error} `./draft-build.js` 尚未落盘或缺少入口导出时（接线故障）。
 */
export function buildDraft(...args) {
  return draftBuildExport('buildDraft', 'build_draft')(...args)
}

/**
 * 解析批量章节答案（对应源包的 `_chapter_batch_answers`）。
 *
 * 源包用星号转发会带出这个私有名（旧调用点按名取用），因此这里同样显式转发，
 * 入参与返回值与 `./draft-build.js` 的实现完全一致。
 * @param {...unknown} args - 直通 `chapterBatchAnswers` 的全部实参。
 * @returns {unknown} `[章号列表, 每章字段列表]` 或 `null`。
 * @throws {Error} `./draft-build.js` 尚未落盘或缺少入口导出时（接线故障）。
 */
export function chapterBatchAnswers(...args) {
  return draftBuildExport('chapterBatchAnswers', 'chapter_batch_answers')(...args)
}

/**
 * 取草案摘要（对应源包的 `_packet_digest`）。
 *
 * 同 {@link chapterBatchAnswers}：源包会带出这个私有名，这里显式转发以保住既有调用点。
 * @param {...unknown} args - 直通 `packetDigest` 的全部实参。
 * @returns {unknown} 64 位小写十六进制摘要。
 * @throws {Error} `./draft-build.js` 尚未落盘或缺少入口导出时（接线故障）。
 */
export function packetDigest(...args) {
  return draftBuildExport('packetDigest', 'packet_digest')(...args)
}

/**
 * 本入口转发的公开名字（对应源包 `__init__.py` 的 `__all__`）。
 *
 * 与源 `__all__` 逐名对应：`DraftConfirmationError`、`build_change_plan`→`buildChangePlan`、
 * `build_draft`→`buildDraft`、`character_preparation`→`characterPreparation`。
 */
export const __ALL__ = Object.freeze([
  'DraftConfirmationError',
  'buildChangePlan',
  'buildDraft',
  'characterPreparation',
])
