/**
 * 与酒馆**有意不同**的行为登记表（单一来源）。
 *
 * 为什么需要
 * ----------
 * 1.17.21 之前的教训：`main` 的双特例、绝对注入重复投放、depth 0 顺序反转，三处偏差都
 * **不是读源码看出来的**，而是"写断言 → 跑 → 打脸"出来的。所以偏差不能靠人记在脑子里，
 * 必须清单化、并被机器强制。
 *
 * 强制方式（双向交叉断言，见 `tests/tavern-preset-hardening.test.mjs`；
 * 源实现侧对应 `tests/unit/test_tavern_parity.py`）：
 *
 * 1. 代码里每个"故意与酒馆不同"的分支，必须用注释打标签：
 *
 *        // DIVERGENCE: <id> — <一句话>
 *
 *    （代码行注释用 `//`，文档块注释用 ` * `；扫描键 {@link DIVERGENCE_TAG_PREFIX}
 *    只到 `DIVERGENCE:` 为止，两种形态都能命中。Python 源实现侧写 `#`。）
 *
 * 2. 本表的键集合必须与源码里扫到的标签集合**完全相等**：
 *    - 打了标签却没登记 → 测试失败（新偏差必须显式登记并写明理由）；
 *    - 登记了却没有标签 → 测试失败（说明偏差已被改掉，条目该删）；
 * 3. 每条偏差还必须有一条**可复现断言**，防止"清单说有偏离、代码其实已经一致"。
 *
 * 4. **登记不进来的偏差**记在 {@link UNREGISTERED_DIVERGENCES}：它同样写明"与酒馆哪里
 *    不同"与保留理由，但**不使用 `DIVERGENCE:` 标签形态**（标签与登记表必须逐名相等，
 *    所以不能一半登记一半打标签）。这是"做了但没记"的显式记录，不是删除。
 *
 * **本清单一条都不能删**（设计方案第 6.5 节明确要求保留登记表）。
 * 条目数被钉死在 5（`tests/compat-capability-report.test.js:471`），因此新增偏差的
 * 完整路径是：登记表 + `src/compat/capability-report.js` 的 area 链接表 + 该计数断言，
 * 三处一起改。
 *
 * @module story-bible/tavern-preset/divergences
 */

/** 本模块导出的全部名字（对照源实现的 `__all__`）。 */
export const __ALL__ = Object.freeze(['DIVERGENCES', 'DIVERGENCE_TAG_PREFIX', 'REASONS'])

/**
 * 源码里用来标记偏离点的**扫描键**。
 *
 * 只到 `DIVERGENCE:` 为止，不含注释引导符：同一个标签在代码行注释里是
 * `// DIVERGENCE: <id>`，在文档块注释里是 ` * DIVERGENCE: <id>`。
 * 此前这里是 Python 的 `'# DIVERGENCE:'`，于是任何按它扫描本目录的检查命中**零个**
 * 标签——"打了标签却没登记"这条断言永远不可能失败（`plan.js` 的
 * `sysprompt-has-no-order-skeleton` 就是这样漏登记的）。
 */
export const DIVERGENCE_TAG_PREFIX = 'DIVERGENCE:'

/**
 * 偏离 id → `[一句话说明「与酒馆哪里不同」, 为什么保留]`（源实现是二元组）。
 *
 * @type {Readonly<Record<string, readonly [string, string]>>}
 */
export const DIVERGENCES = Object.freeze({
  'marker-absence-fallback': Object.freeze([
    '预设没声明某个酒馆标记时，项目内容走兜底投放（资料区末尾）；'
    + '酒馆在 openai.js:1480-1482 只替换**集合里存在**的标记，标记缺失即不注入。',
    '本项目的硬要求是「项目上下文永不丢失」；照搬酒馆会让『预设没声明 '
    + 'worldInfoBefore』的项目静默丢掉设定，属于本项目最不想要的失败方式。',
  ]),
  'missing-system-prompt-key': Object.freeze([
    '条目缺 ``system_prompt`` 键时本地按「可投放」处理；酒馆因为严格 '
    + '``false === prompt.system_prompt``（openai.js:1234）会丢掉它。',
    '酒馆界面产出的预设永远带这个键（实测内置预设 144/144），缺键只出现在手写预设里；'
    + '对手写内容静默丢弃不可接受，故保守注入。',
  ]),
  'injection-depth-granularity': Object.freeze([
    '绝对注入的 depth 按**历史项**计数（本地没有聊天消息数组）；'
    + '酒馆按**聊天消息条数**计数（openai.js:811-860）。',
    '本地历史区由 plan 历史项承载，通常只有 chatHistory 一项；深度方向与分组顺序'
    + '（深度从尾部计数、order 降序、role system→user→assistant）已与酒馆一致，'
    + '差的是计数单位。',
  ]),
  'notchar-speaker-not-modelled': Object.freeze([
    '``{{notChar}}`` 取「视角角色之外的人」（``user`` + 群成员）；'
    + '酒馆取 ``name1`` 侧的 Persona 名（MacroEnvBuilder.js:189-211 的 ``notChar``，'
    + '由「除当前发言角色之外」推导）。',
    '准确取值需要「谁在发言」这一事实，本项目没有建模——角色卡里没有'
    + '「当前发言者」字段，章节请求也不声明发言人。宁可给出可推导的近似并在文档登记，'
    + '也不要凭空猜一个发言者。需要精确值时用 ``chapter_design.preset_env`` 显式覆盖。',
  ]),
  'no-independent-persona-name': Object.freeze([
    '单聊下 ``{{notChar}}`` 回落到**视角角色名**（单卡片时就是角色名本身）；'
    + '酒馆有独立的 ``name1``/Persona 字段，单聊 ``notChar`` 是与角色名**不同**的另一个名字'
    + '（上游 e2e 断言 ``notChar: \'UserSolo\'``）。',
    '本项目按 story-bible 语义推导：**第一张角色卡同时承担「视角角色」**，'
    + '没有与角色分开的 Persona 名字段。补上该字段前无法产出第二个名字；'
    + '用一个编造的名字比回落更糟——它会静默改变作者看到的系统提示词。',
  ]),
  'sysprompt-has-no-order-skeleton': Object.freeze([
    'sysprompt 类预设的顶层 ``content`` 在本地被补成第一条预设正文；'
    + '酒馆没有 sysprompt 类预设，那段 ``content`` 是整段替换系统提示的。',
    '本管线没有"整段替换系统提示"的位置，丢掉作者写下的正文更糟；'
    + '只在预设没有任何可投放块时追加，因此不会重复投放。',
  ]),
})

/**
 * **已实现、但登记不进来**的偏差（单一来源，供审计与后续补齐）。
 *
 * ## 一条曾经卡在这里、现在已经补齐的记录（保留作路径参考）
 *
 * `sysprompt-has-no-order-skeleton` 曾长期留在本表里，因为补齐它**需要同时改本目录
 * 之外的四个地方**（当时的分析写的是三个，实际做下来是四个）：
 *
 * 1. `tests/compat-capability-report.test.js:471` 把条目数**钉死在 5**（设计 §6.5）；
 * 2. `src/compat/capability-report.js` 的 `DIVERGENCE_AREA_MATCHERS` 没有这个 id 的链接；
 * 3. **通用兜底也链不上它** —— 兜底按「正文里长度 ≥8、或含大写且 ≥6 的字段名」反查
 *    area，而这条的正文里没有这样的字段名。所以必须显式补 matcher，不能指望兜底；
 * 4. `plan.js` 里**必须把 `DIVERGENCE:` 标签打回去** —— 标签集合与登记表键集合被
 *    `tests/tavern-preset-hardening.test.mjs` 断言为**双向相等**，只登记不打标签
 *    同样会红。
 *
 * 四处补齐后它已经并入 {@link DIVERGENCES}。**留下来的教训是「通用兜底」不等于
 * 「不用管」**：兜底只覆盖「正文里出现了字段名」的情形，散文式条目链不上。
 *
 * ## 一条**已经修掉**、因而从这里移走的记录（保留作路径参考）
 *
 * `absolute-injection-intra-group-order-reversed` 曾长期留在这里。它记的不是取舍，而是
 * **移植时漏掉的一步**：酒馆 `openai.js:833` 按 order 降序分组、`:838` 按
 * `['system','user','assistant']` push，那是**内部数组**的顺序；`:864` 的
 * `messages.reverse()` 把块内顺序也翻了过来，**最终输出**才是
 * `injection_order` 升序、role `assistant → user → system`。
 * 本地两处实现（`plan.js` 与 `compat/preset-compile.js`）只照抄了前两处。
 *
 * 现已两处同步修正，并把 `tests/compat-preset-compile.test.js` 的断言改成**最终输出**的顺序。
 * 它**不再是一条差异**，所以从这个表里移走 —— 一张「当前仍存在的差异」表不该留着已闭合的条目。
 *
 * ## 目前留在这里的一条
 *
 * 暂无。**本表为空是正常状态**：它是「已实现但登记不进来」的暂存区，不是常设清单。
 * 为空时 {@link UNREGISTERED_DIVERGENCES} 的守卫只校验结构，不再要求非空。
 *
 * @type {Readonly<Record<string, readonly [string, string]>>}
 */
export const UNREGISTERED_DIVERGENCES = Object.freeze({})

/**
 * 便于引用的理由子集（测试用来断言理由非空）。
 * @type {Readonly<Record<string, string>>}
 */
export const REASONS = Object.freeze(
  Object.fromEntries(Object.entries(DIVERGENCES).map(([key, value]) => [key, value[1]])),
)