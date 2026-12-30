/**
 * 宏展开引擎（设计文档第 6.4 节）。
 *
 * 设计依据
 * --------
 * 第 6.4 节把宏**分成三组，处理方式不同**，本模块把这条要求落成三条互不混淆的代码路径：
 *
 * 1. **可确定替换的值与字符串宏** → {@link DETERMINISTIC_MACROS}。取值只依赖环境快照，
 *    **空值行为逐条写死**在 {@link MISSING_BEHAVIOR} 里（例如 `{{user}}` 未设置时展开成
 *    **空串**，而不是保留原文、也不是 `undefined`）。判断依据是酒馆源码，每条都在表里
 *    给出 `文件:行号`。
 * 2. **随机、时间、变量读写等有状态宏** → {@link STATEFUL_MACROS}。随机源与时间**可注入**
 *    （{@link createRandomSource} / `environment.time` / `options.now`），本模块**从不**
 *    直接调用 `Math.random` 或 `Date.now`；变量写入走 {@link createVariableScope}，
 *    `preview` 模式下**不写回正式变量**（第 6.4 节硬要求，开发树的
 *    `tests/compat-macros.test.js` 有专门用例；本包分发的用例在 `tests/`）。
 * 3. **脚本、扩展或外部动作宏** → {@link SCRIPT_MACROS}。**未实现时不执行**：原文原样保留，
 *    并产生诊断。出现在 `environment.requiredMacros`（或 `options.requiredMacros`）里的
 *    脚本宏进入 `blocked`，调用方据此**阻塞**正式写作——绝不把宏文本当提示词悄悄发出去。
 *
 * 求值顺序与嵌套
 * --------------
 * 第 6.4 节明确「**不能用单次正则替换充当完整解释器**」，因此本模块保留
 * **tokenizer → 解析器 → CST 求值器 → 后处理器**四段管线，与冻结版本 1.18.0 的
 * `public/scripts/macros/engine/` 同构：
 *
 * | 阶段 | 酒馆依据 | 本模块 |
 * |---|---|---|
 * | 预处理器 priority 10：`{{time_UTC±N}}` → `{{time::UTC±N}}` | `MacroEngine.js:278-281` | {@link runPreProcessors} |
 * | 预处理器 priority 20：`<USER>` 等旧标记改写 | `MacroEngine.js:285-293` | {@link runPreProcessors} |
 * | 词法 + 语法解析，失败回落原文 | `MacroEngine.js:125`、`:136-139` | {@link tokenize} + {@link parse} |
 * | 作用域宏配对，作用域内容作为**最后一个无名参数** | `MacroCstWalker.js:1140-1255` | {@link parse} |
 * | 嵌套宏**内层优先**（参数先求值，再执行外层） | `MacroCstWalker.js:356`、`:396-436` | {@link evaluateNode} |
 * | 唯一例外：`{{if}}` 的 `delayArgResolution:true` | `core-macros.js:158`、`:200-211` | {@link evaluateIf} |
 * | 未知宏原样保留 | `MacroEngine.js:216-218` | `missing` + `diagnostics` |
 * | handler 抛错原样保留 | `MacroEngine.js:229-237` | `diagnostics` + 原文 |
 * | 后处理器 priority 10：`\{` → `{`、`\}` → `}` | `MacroEngine.js:305-308` | {@link runPostProcessors} |
 * | 后处理器 priority 20：删除 `{{trim}}` 及两侧换行 | `MacroEngine.js:313-316` | {@link runPostProcessors} |
 * | 后处理器 priority 30：清除残留 ELSE_MARKER | `MacroEngine.js:319-322` | {@link runPostProcessors} |
 *
 * **转义**：`\{\{` 不构成宏起始符（`MacroLexer.js:48-50` 的 `Plaintext` / `PlaintextOpenBrace`），
 * 因此原样透传，直到后处理阶段才剥掉反斜杠（`MacroEngine.js:302-308`）。
 *
 * **诊断位置**：`diagnostics[].position` 是宏在**原始输入文本**里的起始下标；作用域内容里
 * 的嵌套宏用 `contextOffset` 累加偏移（与 `MacroCstWalker.js:1117-1118` 同义），因此深层嵌套
 * 也能定位回原文。
 *
 * 已知行为差异（相对酒馆 1.18.0）
 * ------------------------------
 * 1. `deterministic-user-empty`：酒馆 `{{user}}` 取 `name1 ?? ''`（`MacroEnvBuilder.js:133`），
 *    本项目同样返回**空串**；但本项目的 `author.name` 缺省时由 `preset-compile.js` 填
 *    `DEFAULT_USER`，所以**只在本模块单独使用时**才看得到空串——两种行为都在测试里写死。
 * 2. `random-injected-source`：酒馆 `{{random}}` 用 `seedrandom(..., {entropy:true})` 真随机
 *    （`core-macros.js:356`），本模块改用**确定种子**：`{{random}}` / `{{pick}}` 的种子由
 *    「位置 + 候选内容」（`{{pick}}` 另加聊天哈希与 reroll 种子）派生，**不读注入的随机源**，
 *    因此同一段文本每次求值结果相同；真正读随机源的只有 `{{roll}}`。
 * 3. `time-injected-snapshot`：酒馆 `{{time}}` 是 `moment().format('LT')`（本地化、随环境变化），
 *    本模块按 `environment.time` 的 ISO 快照生成固定格式，不随运行环境漂移。
 * 4. `script-macros-not-executed`：`{{summary}}`、`{{authorsNote}}`、`{{hasExtension}}` 等
 *    依赖 DOM / 扩展注册表的宏**不执行**，原文保留并诊断；必需时阻塞。
 * 5. `instruct-empty-when-disabled`：instruct 未启用时酒馆返回空串（`instruct-macros.js` 的
 *    `isEnabled`），本模块用 `environment.instruct.enabled` 显式表达同一判据。
 * 6. `roll-dice-limit`：酒馆 `{{roll}}` 交给 `droll@0.2.1`，而 `droll` 对**骰子数与面数没有任何
 *    上限**（`droll.js:62` 的 `/^([1-9]\d*)?d([1-9]\d*)([+-]\d+)?$/` 只做词法校验，
 *    `droll.js:95-97` 直接 `for (a=0; a<numDice; a++)` 掷满 `numDice` 次）。本模块加了
 *    {@link MAX_ROLL_DICE} / {@link MAX_ROLL_SIDES} 上限并记
 *    {@link MACRO_DIAGNOSTIC_CODES}.ROLL_LIMIT_EXCEEDED——这是**有意加固**，不是对齐上游。
 *
 * 本模块达到 **C2（组装兼容）**：作用域、宏、顺序可对齐；它不发起任何网络请求，因此不声称 C3。
 *
 * 依赖说明：本模块**不 import** `./preset-compile.js`（避免与生成顺序耦合）。若环境缺少
 * `macroValues`，{@link deriveMacroValues} 会按与 `preset-compile.js` 的 `macroValuesOf`
 * **同语义**的规则就地推导一份，保证单独导入本模块也能工作。
 *
 * @module compat/macros
 */

// --------------------------------------------------------------------------
// 常量：宏分组与诊断码
// --------------------------------------------------------------------------

/**
 * 宏的三组分类（第 6.4 节）。
 *
 * @type {Readonly<{DETERMINISTIC: 'deterministic', STATEFUL: 'stateful', SCRIPT: 'script'}>}
 */
export const MACRO_GROUP = Object.freeze({
  /** 可确定替换的值与字符串宏：取值只依赖环境快照，空值行为固定。 */
  DETERMINISTIC: 'deterministic',
  /** 随机、时间、变量读写等有状态宏：走任务级快照与受控状态。 */
  STATEFUL: 'stateful',
  /** 脚本、扩展或外部动作宏：未实现时不执行，必需时阻塞。 */
  SCRIPT: 'script',
})

/**
 * 稳定诊断码 → 中文说明。
 *
 * `diagnostics[].code` 只会取这里的键；调用方可以按码断言，不必匹配中文文案。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const MACRO_DIAGNOSTIC_CODES = Object.freeze({
  /** 宏体为空（`{{}}`）。 */
  EMPTY_BODY: 'EMPTY_BODY',
  /** 环境里没有该宏的取值：原文保留。 */
  UNKNOWN_MACRO: 'UNKNOWN_MACRO',
  /** 环境里登记了该宏但本次没有取值：按该宏的固定空值行为展开。 */
  EMPTY_VALUE: 'EMPTY_VALUE',
  /** 已知宏取值非空，正常展开。 */
  RESOLVED: 'RESOLVED',
  /** 脚本 / 扩展宏未实现：不执行，原文保留。 */
  SCRIPT_MACRO_NOT_IMPLEMENTED: 'SCRIPT_MACRO_NOT_IMPLEMENTED',
  /** **必需**但未实现：调用方据此阻塞（第 6.4 节）。 */
  REQUIRED_MACRO_BLOCKED: 'REQUIRED_MACRO_BLOCKED',
  /** 有状态宏在 preview 模式下未写回正式变量。 */
  PREVIEW_WRITE_NOT_COMMITTED: 'PREVIEW_WRITE_NOT_COMMITTED',
  /** 有状态宏在 apply 模式下已提交写入。 */
  STATEFUL_WRITE_COMMITTED: 'STATEFUL_WRITE_COMMITTED',
  /** 随机宏取值，记录种子与抽取序号以便复现。 */
  RANDOM_DRAW: 'RANDOM_DRAW',
  /** 随机宏没有候选列表。 */
  RANDOM_LIST_EMPTY: 'RANDOM_LIST_EMPTY',
  /** 骰式公式非法。 */
  ROLL_FORMULA_INVALID: 'ROLL_FORMULA_INVALID',
  /** 骰式的骰子数或面数超过 {@link MAX_ROLL_DICE} / {@link MAX_ROLL_SIDES}：未掷骰。 */
  ROLL_LIMIT_EXCEEDED: 'ROLL_LIMIT_EXCEEDED',
  /** 变量名不合法。 */
  VARIABLE_NAME_INVALID: 'VARIABLE_NAME_INVALID',
  /** 作用域宏（`{{x}}...{{/x}}`）的闭合标签缺失。 */
  UNCLOSED_SCOPE: 'UNCLOSED_SCOPE',
  /** 闭合标签没有匹配的开启标签：原文保留。 */
  UNMATCHED_CLOSE: 'UNMATCHED_CLOSE',
  /** 宏语法非法（缺 `}}`、标识符不合法等）。 */
  SYNTAX_ERROR: 'SYNTAX_ERROR',
  /** `{{else}}` 出现在 `{{if}}` 作用域之外。 */
  ELSE_OUTSIDE_IF: 'ELSE_OUTSIDE_IF',
  /** 非作用域 `{{trim}}`：由后处理器删除并吃掉两侧换行。 */
  TRIM_POSTPROCESSED: 'TRIM_POSTPROCESSED',
  /** 变量作用域未注入，已用空存储 + preview 模式兜底。 */
  VARIABLE_SCOPE_DEFAULTED: 'VARIABLE_SCOPE_DEFAULTED',
  /** 时间快照缺失，时间类宏按固定空值行为展开。 */
  TIME_SNAPSHOT_MISSING: 'TIME_SNAPSHOT_MISSING',
  /** 宏属于未知分组：按脚本宏处理（保守：不执行）。 */
  GROUP_UNKNOWN: 'GROUP_UNKNOWN',
  /** 宏不接受作用域内容：开启/闭合标签与内容一并原文保留（`MacroCstWalker.js:1181-1189`）。 */
  SCOPE_NOT_ACCEPTED: 'SCOPE_NOT_ACCEPTED',
  /** 宏嵌套超过 {@link MAX_MACRO_NESTING_DEPTH} 层：停止下潜，原文保留。 */
  NESTING_TOO_DEEP: 'NESTING_TOO_DEEP',
  /** handler 求值抛错：按酒馆语义原样保留宏文本（`MacroEngine.js:229-237`）。 */
  HANDLER_FAILED: 'HANDLER_FAILED',
})

/**
 * 宏嵌套深度上限。
 *
 * 解析（`parse` 里 `build` 的递归）与求值（`evaluateNode` ↔ `evaluateIf` ↔ `evaluateText`
 * 的递归）都按嵌套层数递归，深到几千层时 V8 抛 `RangeError: Maximum call stack size exceeded`
 * ——异常**直接穿出** `expand()`，而本模块的契约是「**不抛错**，只记诊断」
 * （{@link MacroExpansionResult} 的 `missing` 条目写明「不抛错」）。超过上限时停止下潜、
 * 整段原文保留并记 {@link MACRO_DIAGNOSTIC_CODES}.NESTING_TOO_DEEP。
 *
 * 256 层远高于真实预设的嵌套深度（个位数），又远低于实测溢出阈值：作用域嵌套
 * `{{if 1}}` 重复 3500 层仍可求值、4000 层溢出；参数嵌套 `{{random::` 重复 1000 层仍可求值、
 * 2000 层溢出。
 *
 * @type {number}
 */
const MAX_MACRO_NESTING_DEPTH = 256

/**
 * 接受**作用域内容**的宏（`MacroCstWalker.js:1296-1330` 的 `#canAcceptScopedContent`）。
 *
 * 不在这张表里的宏遇到 `{{x}}...{{/x}}` 时，开启标签、内容与闭合标签**一并原文保留**，
 * 并记 {@link MACRO_DIAGNOSTIC_CODES}.SCOPE_NOT_ACCEPTED。
 *
 * @type {ReadonlySet<string>}
 */
const SCOPED_CAPABLE_MACROS = new Set([
  'if', 'else', 'trim',
  'setvar', 'addvar', 'incvar', 'decvar', 'deletevar', 'flushvar',
  'setglobalvar', 'addglobalvar', 'incglobalvar', 'decglobalvar',
  'deleteglobalvar', 'flushglobalvar',
])

/**
 * **可确定替换**宏名清单（第 6.4 节第一组）。
 *
 * 名字逐字符照抄 `assets/compat/macro-environment.json` 的 `macros[].name`，
 * 别名（`maxPromptTokens`、`description`、`varexists` 等）一并列出。
 *
 * @type {Readonly<string[]>}
 */
export const DETERMINISTIC_MACROS = Object.freeze([
  // 工具与空白（core-macros.js）
  'space', 'newline', 'noop', 'trim', 'reverse', '//', 'comment',
  // 条件与作用域
  'if', 'else',
  // 采样与长度
  'maxPrompt', 'maxPromptTokens', 'maxContext', 'maxContextTokens',
  'maxResponse', 'maxResponseTokens',
  // 后端与扩展注入
  'banned', 'outlet',
  // 会话状态
  'input', 'model', 'original', 'isMobile',
  // 名字与参与者（env-macros.js）
  'user', 'char', 'group', 'groupNotMuted', 'notChar', 'charIfNotGroup',
  // 角色卡字段（env-macros.js）
  'charPrompt', 'charInstruction', 'charDescription', 'description',
  'charPersonality', 'personality', 'charScenario', 'scenario',
  'persona', 'mesExamplesRaw', 'mesExamples', 'charDepthPrompt',
  'charCreatorNotes', 'creatorNotes', 'charFirstMessage', 'greeting',
  'charVersion', 'version', 'char_version',
  // 聊天记录（chat-macros.js）
  'lastMessage', 'lastMessageId', 'lastUserMessage', 'lastCharMessage',
  'firstIncludedMessageId', 'firstDisplayedMessageId',
  'lastSwipeId', 'currentSwipeId', 'allChatRange',
  // 时间与日期（time-macros.js）
  'time', 'date', 'weekday', 'isotime', 'isodate', 'datetimeformat',
  'idleDuration', 'idle_duration', 'timeDiff',
  // 指令模式（instruct-macros.js）
  'instructStoryStringPrefix', 'instructStoryStringSuffix',
  'instructUserPrefix', 'instructInput', 'instructUserSuffix',
  'instructAssistantPrefix', 'instructOutput', 'instructAssistantSuffix',
  'instructSeparator', 'instructSystemPrefix', 'instructSystemSuffix',
  'instructFirstAssistantPrefix', 'instructFirstOutputPrefix',
  'instructLastAssistantPrefix', 'instructLastOutputPrefix',
  'instructStop', 'instructUserFiller', 'instructSystemInstructionPrefix',
  'instructFirstUserPrefix', 'instructLastUserPrefix',
  // 别名 `instructFirstInput` / `instructLastInput` 与主名同处注册（instruct-macros.js:53-54）。
  'instructFirstInput', 'instructLastInput',
  'defaultSystemPrompt', 'systemPrompt', 'exampleSeparator', 'chatStart',
  // `defaultSystemPrompt` 的别名（instruct-macros.js:57）；`exampleSeparator` 的别名（:74）。
  'instructSystem', 'instructSystemPrompt', 'chatSeparator',
  // --- 插件新增（酒馆没有、本项目需要；不混进酒馆名字段） ---
  // 只有这两个：`lastUserMessage` 是酒馆自带宏（chat-macros.js:24），不是插件字段。
  'pov', 'speaker',
])

/**
 * **有状态**宏名清单（第 6.4 节第二组）。
 *
 * 变量读写 14 个（`variable-macros.js`，含别名 `varexists` / `flushvar` /
 * `globalvarexists` / `flushglobalvar`），随机与骰子 3 个（`core-macros.js`），
 * 会话状态 1 个（`state-macros.js` 的 `lastGenerationType`）。
 *
 * @type {Readonly<string[]>}
 */
export const STATEFUL_MACROS = Object.freeze([
  'roll', 'random', 'pick',
  'setvar', 'addvar', 'incvar', 'decvar', 'getvar', 'hasvar', 'deletevar',
  'setglobalvar', 'addglobalvar', 'incglobalvar', 'decglobalvar',
  'getglobalvar', 'hasglobalvar', 'deleteglobalvar',
  'varexists', 'flushvar', 'globalvarexists', 'flushglobalvar',
  'lastGenerationType',
])

/**
 * **脚本 / 扩展 / 外部动作**宏名清单（第 6.4 节第三组）。
 *
 * 这些宏在酒馆里依赖扩展注册表、DOM 或扩展设置，本模块**不执行**它们。
 *
 * @type {Readonly<string[]>}
 */
export const SCRIPT_MACROS = Object.freeze([
  'hasExtension', 'summary',
  'authorsNote', 'charAuthorsNote', 'defaultAuthorsNote',
  'reasoningPrefix', 'reasoningSuffix', 'reasoningSeparator',
  'charPrefix', 'charNegativePrefix',
])

/**
 * 宏名（小写）→ **权威取值键**。
 *
 * 别名在酒馆里指向同一个 `MacroDefinition`（`MacroRegistry.js:215-217`），因此取值必须
 * 与主名完全一致。这张表只登记 `assets/compat/macro-environment.json` 里 `aliases`
 * 明确写出的 27 条对应关系（逐条附源码行号依据），**不凭印象添加**。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const MACRO_ALIASES = Object.freeze({
  // 工具与空白
  comment: '//',
  // 采样与长度
  maxprompttokens: 'maxprompt',
  maxcontexttokens: 'maxcontext',
  maxresponsetokens: 'maxresponse',
  // 角色卡字段
  description: 'chardescription',
  personality: 'charpersonality',
  scenario: 'charscenario',
  creatornotes: 'charcreatornotes',
  greeting: 'charfirstmessage',
  version: 'charversion',
  char_version: 'charversion',
  // 时间与日期
  idle_duration: 'idleduration',
  // 变量读写
  varexists: 'hasvar',
  globalvarexists: 'hasglobalvar',
  flushvar: 'deletevar',
  flushglobalvar: 'deleteglobalvar',
  // 名字与参与者
  charifnotgroup: 'group',
  // 指令模式
  instructinput: 'instructuserprefix',
  instructoutput: 'instructassistantprefix',
  instructseparator: 'instructassistantsuffix',
  instructfirstoutputprefix: 'instructfirstassistantprefix',
  instructlastoutputprefix: 'instructlastassistantprefix',
  // `instructFirstInput` / `instructLastInput` 分别与 `instructFirstUserPrefix` /
  // `instructLastUserPrefix` 同处注册（instruct-macros.js:53-54），
  // **不是**与 `instructInput` 同族——这是一处容易搞错的别名。
  instructfirstinput: 'instructfirstuserprefix',
  instructlastinput: 'instructlastuserprefix',
  // `instructSystem` / `instructSystemPrompt` 是 `defaultSystemPrompt` 的别名
  // （instruct-macros.js:57），取值来自 `power_user.sysprompt.content`；
  // `systemPrompt` 则是另一条宏（允许角色卡覆盖），两者不能合并。
  instructsystem: 'defaultsystemprompt',
  instructsystemprompt: 'defaultsystemprompt',
  // `chatSeparator` 是 `exampleSeparator` 的别名（instruct-macros.js:74）。
  chatseparator: 'exampleseparator',
})

/**
 * 宏名（小写）→ 分组。未登记的名字不在表里，调用方按 {@link macroGroupOf} 处理。
 *
 * 建表时把**别名**也按主名归入同一组：别名在酒馆里指向同一个 `MacroDefinition`
 * （`MacroRegistry.js:215-217`），因此分组与取值都必须与主名一致。
 *
 * @type {ReadonlyMap<string, string>}
 */
export const MACRO_GROUPS = new Map([
  ...DETERMINISTIC_MACROS.map((name) => /** @type {[string, string]} */ ([name.toLowerCase(), MACRO_GROUP.DETERMINISTIC])),
  ...STATEFUL_MACROS.map((name) => /** @type {[string, string]} */ ([name.toLowerCase(), MACRO_GROUP.STATEFUL])),
  ...SCRIPT_MACROS.map((name) => /** @type {[string, string]} */ ([name.toLowerCase(), MACRO_GROUP.SCRIPT])),
])

// 别名并入同一分组（主名已在表里；这里只补别名自己的键）。
for (const [alias, canonical] of Object.entries(MACRO_ALIASES)) {
  const group = MACRO_GROUPS.get(canonical)
  if (group !== undefined) MACRO_GROUPS.set(alias, group)
}

/**
 * 查询宏名所属分组。
 *
 * @param {string} name - 宏名（大小写不敏感）。
 * @returns {string|null} {@link MACRO_GROUP} 的取值；未登记时返回 `null`。
 */
export function macroGroupOf(name) {
  if (typeof name !== 'string') return null
  return MACRO_GROUPS.get(name.toLowerCase()) ?? null
}

/**
 * 判断某个宏是否**已实现**（本模块能真正求值）。
 *
 * 未知宏一律视为未实现——「不猜」的代价必须可见。
 *
 * @param {string} name - 宏名。
 * @returns {boolean} 已实现返回 `true`。
 */
export function isImplementedMacro(name) {
  const group = macroGroupOf(name)
  return group === MACRO_GROUP.DETERMINISTIC || group === MACRO_GROUP.STATEFUL
}

/**
 * `{{else}}` 哨兵（`core-macros.js:20`）。
 *
 * 作用域外使用时返回该哨兵，由后处理器清除（`MacroEngine.js:319-322`）。
 *
 * @type {string}
 */
export const ELSE_MARKER = '\u0000\u001FELSE\u001F\u0000'

/**
 * 后处理器要删除的**非作用域** `{{trim}}` 形态（`MacroEngine.js:313-316`）。
 *
 * @type {RegExp}
 */
const TRIM_POSTPROCESS_PATTERN = /(?:\r?\n)*\{\{trim\}\}(?:\r?\n)*/gi

/**
 * 旧式名字宏 → 新宏名（`MacroEngine.js:287-291`）。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const LEGACY_NAME_MACROS = Object.freeze({
  USER: 'user',
  BOT: 'char',
  CHAR: 'char',
  GROUP: 'group',
  CHARIFNOTGROUP: 'charIfNotGroup',
})

/**
 * 旧式 `{{time_UTC±N}}` 改写（`MacroEngine.js:279`）。
 *
 * @type {RegExp}
 */
const LEGACY_TIME_PATTERN = /\{\{time_(UTC[+-]\d+)\}\}/gi

/**
 * 变量简写标识符（`MacroLexer.js:26` 的 `MACRO_VARIABLE_SHORTHAND_PATTERN`）。
 *
 * 必须以字母开头、以词字符结尾（不能以 `-` 结尾，否则会与 `--` 运算符冲突）。
 *
 * @type {RegExp}
 */
const VARIABLE_NAME_PATTERN = /^[a-zA-Z](?:[\w-]*[\w])?$/

/**
 * 变量简写运算符全表，**长模式在前**（`MacroLexer.js:118-146`）。
 *
 * @type {Readonly<string[]>}
 */
export const VARIABLE_OPERATORS = Object.freeze([
  '++', '--', '??=', '??', '||=', '||', '-=', '==', '!=', '>=', '>', '<=', '<', '+=', '=',
])

// --------------------------------------------------------------------------
// 小工具
// --------------------------------------------------------------------------

/**
 * 是否为普通对象（排除 `null` 与数组）。
 *
 * @param {unknown} value - 任意值。
 * @returns {boolean} 是普通对象返回 `true`。
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 把任意取值归一成字符串（`null` / `undefined` → 空串），
 * 与 `MacroEngine.js:332-348` 的 `normalizeMacroResult` 同语义。
 *
 * @param {unknown} value - 任意值。
 * @returns {string} 归一后的字符串。
 */
function normalizeValue(value) {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value) || (typeof value === 'object')) {
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

/**
 * 把任意取值归一成 `Record<string, string>`（非对象返回空表）。
 *
 * @param {unknown} value - 原始取值。
 * @returns {Record<string, string>} 字符串映射。
 */
function normalizeStringMap(value) {
  /** @type {Record<string, string>} */
  const out = {}
  if (!isPlainObject(value)) return out
  for (const [key, item] of Object.entries(value)) out[String(key)] = normalizeValue(item)
  return out
}

/**
 * 字符串 → 32 位无符号种子（FNV-1a，确定性；不使用 `Math.random`）。
 *
 * @param {string} text - 任意文本。
 * @returns {number} 32 位无符号整数。
 */
function seedFromText(text) {
  let hash = 0x811c9dc5
  const source = String(text)
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/**
 * 确定性的 32 位 PRNG（mulberry32）。
 *
 * @param {number} seed - 32 位无符号种子。
 * @returns {() => number} 返回 `[0, 1)` 的函数。
 */
function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 构造一个**可注入**的随机源。
 *
 * 第 6.4 节要求随机源进入任务记录，因此本模块**从不**直接调用 `Math.random`：
 * 调用方要么用本函数显式构造，要么直接传一个 `() => number`。
 *
 * - 给定 `seed`：使用确定性 PRNG，同一 `seed` 与同一调用序号永远得到同一结果；
 * - 未给定 `seed`：返回 `Math.random` 的**引用**（调用方自己承担不可复现，并在
 *   任务记录里标明）。这是唯一一处允许触达 `Math.random` 的地方。
 *
 * **谁真的用 `next()`**：只有 `{{roll}}`。`{{random}}` / `{{pick}}` 的种子由「位置 + 候选内容」
 * 派生（见 `evaluateStateful`），**不读** `next()`，所以 `reproducible === false` 时它们的
 * 结果照样是确定的——诊断文案必须按这条事实写，不能笼统说「随机源不可复现」。
 *
 * @param {number|string|null} [seed] - 任务级种子；`null` 表示真随机。
 * @returns {{next: () => number, seed: number|null, reproducible: boolean}} 随机源。
 */
export function createRandomSource(seed = null) {
  if (seed === null || seed === undefined) {
    return { next: () => Math.random(), seed: null, reproducible: false }
  }
  const numeric = typeof seed === 'number' ? seed : seedFromText(String(seed))
  const rng = mulberry32(numeric >>> 0)
  return { next: rng, seed: numeric >>> 0, reproducible: true }
}

/**
 * 把文本转义成诊断里可读的单行片段。
 *
 * @param {string} text - 原始片段。
 * @param {number} [limit] - 最大长度，默认 60。
 * @returns {string} 单行片段。
 */
function excerpt(text, limit = 60) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

// --------------------------------------------------------------------------
// 变量作用域（第 6.4 节：预览不能改变正式变量）
// --------------------------------------------------------------------------

/**
 * 变量写入日志的一条记录。
 *
 * @typedef {object} VariableJournalEntry
 * @property {'set'|'add'|'inc'|'dec'|'delete'} op - 操作类型。
 * @property {'local'|'global'} scope - 变量作用域。
 * @property {string} name - 变量名。
 * @property {string} value - 本次操作产出的值（`delete` 为 `''`）。
 * @property {string} before - 操作前的值（`''` 表示不存在或为空）。
 * @property {boolean} committed - 是否已写回正式存储。
 */

/**
 * 受控变量作用域。
 *
 * **关键不变量**：`mode === 'preview'` 时 {@link VariableScope#set} /
 * {@link VariableScope#delete} **只写入本对象的 overlay**，正式存储（`store.local` /
 * `store.global`）**一个字节都不动**；`apply` 模式才直接写回，并由
 * {@link VariableScope#commit} 统一落库。
 *
 * 语义对照酒馆：`ctx.variables.local` / `ctx.variables.global` 分别落在
 * `chat_metadata.variables`（`variables.js:23-24`、`:77`）与
 * `extension_settings.variables.global`（`extensions.js:205-207`）。
 */
export class VariableScope {
  /**
   * @param {object} [options] - 构造参数。
   * @param {'preview'|'apply'} [options.mode] - 模式，默认 `preview`。
   * @param {Record<string, string>} [options.local] - 正式局部变量存储（**会被 apply 模式直接改写**）。
   * @param {Record<string, string>} [options.global] - 正式全局变量存储。
   */
  constructor({ mode = 'preview', local = {}, global = {} } = {}) {
    /** @type {'preview'|'apply'} */
    this.mode = mode === 'apply' ? 'apply' : 'preview'
    /** @type {Record<string, string>} */
    this.store = { local, global }
    /** @type {Record<string, string>} */
    this.overlay = { local: {}, global: {} }
    /** @type {Record<string, boolean>} */
    this.deleted = { local: {}, global: {} }
    /** @type {VariableJournalEntry[]} */
    this.journal = []
    /** @type {string[]} 本次读到过的变量（`local:name` / `global:name`）。 */
    this.reads = []
  }

  /**
   * 读一个变量。
   *
   * preview 模式下先看 overlay；`apply` 模式下 overlay 为空，直接看正式存储。
   *
   * @param {'local'|'global'} scope - 变量作用域。
   * @param {string} name - 变量名。
   * @returns {string} 变量值；不存在时返回空串。
   */
  get(scope, name) {
    const key = `${scope}:${name}`
    if (!this.reads.includes(key)) this.reads.push(key)
    // `deleted` 桶是普通对象，`this.deleted.local['constructor']` 会沿原型链取到 Object
    // 构造函数（真值），于是**任何**与 `Object.prototype` 同名的变量都被当成「已删除」，
    // 读到空串。只认显式写下的 `true`。
    const isDeleted = (scope === 'local' ? this.deleted.local[name] : this.deleted.global[name]) === true
    if (isDeleted) return ''
    const bucket = scope === 'local' ? this.overlay.local : this.overlay.global
    if (Object.prototype.hasOwnProperty.call(bucket, name)) return bucket[name]
    const store = scope === 'local' ? this.store.local : this.store.global
    // 正式存储同样是普通对象：只有**自有**键才算「有值」，否则 `store['constructor']`
    // 会把原生函数体当成变量值交出去（`normalizeValue` 会把它变成
    // `function Object() { [native code] }`）。
    if (!Object.prototype.hasOwnProperty.call(store, name)) return ''
    return normalizeValue(store[name])
  }

  /**
   * 变量是否存在。
   *
   * @param {'local'|'global'} scope - 变量作用域。
   * @param {string} name - 变量名。
   * @returns {boolean} 存在返回 `true`。
   */
  has(scope, name) {
    const key = `${scope}:${name}`
    if (!this.reads.includes(key)) this.reads.push(key)
    // 与 {@link VariableScope#get} 同一条判据：`deleted` 桶只有显式 `true` 才算删除，
    // 否则 `deleted.local['toString']` 的真值会把**确实存在**的变量报成不存在。
    const isDeleted = (scope === 'local' ? this.deleted.local[name] : this.deleted.global[name]) === true
    if (isDeleted) return false
    const bucket = scope === 'local' ? this.overlay.local : this.overlay.global
    if (Object.prototype.hasOwnProperty.call(bucket, name)) return true
    const store = scope === 'local' ? this.store.local : this.store.global
    return Object.prototype.hasOwnProperty.call(store, name)
  }

  /**
   * 写一个变量。
   *
   * preview 模式写 overlay（**不写回**），apply 模式写正式存储。
   *
   * @param {'local'|'global'} scope - 变量作用域。
   * @param {string} name - 变量名。
   * @param {unknown} value - 新值。
   * @returns {string} 写入后的字符串值。
   */
  set(scope, name, value) {
    const before = this.get(scope, name)
    const next = normalizeValue(value)
    if (scope === 'local') this.deleted.local[name] = false
    else this.deleted.global[name] = false
    if (this.mode === 'apply') {
      if (scope === 'local') this.store.local[name] = next
      else this.store.global[name] = next
    } else {
      if (scope === 'local') this.overlay.local[name] = next
      else this.overlay.global[name] = next
    }
    this.journal.push({
      op: 'set', scope, name, value: next, before, committed: this.mode === 'apply',
    })
    return next
  }

  /**
   * 删除一个变量。
   *
   * @param {'local'|'global'} scope - 变量作用域。
   * @param {string} name - 变量名。
   * @returns {string} 恒为空串（与 `variable-macros.js:152-155` 的返回值一致）。
   */
  delete(scope, name) {
    const before = this.get(scope, name)
    if (scope === 'local') this.deleted.local[name] = true
    else this.deleted.global[name] = true
    if (this.mode === 'apply') {
      if (scope === 'local') delete this.store.local[name]
      else delete this.store.global[name]
    }
    this.journal.push({
      op: 'delete', scope, name, value: '', before, committed: this.mode === 'apply',
    })
    return ''
  }

  /**
   * 数值相加 / 字符串追加（`variable-macros.js:52-55`）。
   *
   * 两边都能转成有限数值时相加，否则按字符串拼接。
   *
   * @param {'local'|'global'} scope - 变量作用域。
   * @param {string} name - 变量名。
   * @param {unknown} value - 增量。
   * @returns {string} 运算后的值。
   */
  add(scope, name, value) {
    const before = this.get(scope, name)
    const left = Number(before)
    const right = Number(value)
    const next = before !== '' && Number.isFinite(left) && Number.isFinite(right)
      ? String(left + right)
      : `${before}${normalizeValue(value)}`
    this.set(scope, name, next)
    this.journal[this.journal.length - 1].op = 'add'
    return next
  }

  /**
   * 自增（`variable-macros.js:72-75`）。
   *
   * 变量不存在时创建并从 0 起算。
   *
   * @param {'local'|'global'} scope - 变量作用域。
   * @param {string} name - 变量名。
   * @returns {string} 自增后的值。
   */
  inc(scope, name) {
    const next = String(Number(this.get(scope, name) || 0) + 1)
    this.set(scope, name, next)
    this.journal[this.journal.length - 1].op = 'inc'
    return next
  }

  /**
   * 自减（`variable-macros.js:92-95`）。
   *
   * @param {'local'|'global'} scope - 变量作用域。
   * @param {string} name - 变量名。
   * @returns {string} 自减后的值。
   */
  dec(scope, name) {
    const next = String(Number(this.get(scope, name) || 0) - 1)
    this.set(scope, name, next)
    this.journal[this.journal.length - 1].op = 'dec'
    return next
  }

  /**
   * 把 preview 的 overlay **显式提交**到正式存储。
   *
   * 这是「预览 → 正式」的唯一闸门：调用方在用户确认后才调用。`apply` 模式下无需调用
   * （写入已直接落库），重复调用是幂等的。
   *
   * @returns {{committed: number}} 本次提交的变量条数。
   */
  commit() {
    let committed = 0
    for (const scope of ['local', 'global']) {
      const bucket = this.overlay[scope]
      const store = scope === 'local' ? this.store.local : this.store.global
      for (const [name, value] of Object.entries(bucket)) {
        store[name] = value
        committed += 1
      }
      for (const name of Object.keys(this.deleted[scope])) {
        if (this.deleted[scope][name]) {
          delete store[name]
          committed += 1
        }
      }
      this.overlay[scope] = {}
      this.deleted[scope] = {}
    }
    for (const entry of this.journal) entry.committed = true
    return { committed }
  }

  /**
   * 丢弃 preview 的 overlay（正式存储始终没被碰过）。
   *
   * @returns {void}
   */
  rollback() {
    this.overlay = { local: {}, global: {} }
    this.deleted = { local: {}, global: {} }
  }

  /**
   * 导出一份可放进任务记录的变量状态。
   *
   * @returns {{mode: string, journal: VariableJournalEntry[], local: Record<string, string>, global: Record<string, string>, reads: string[]}} 快照。
   */
  snapshot() {
    return {
      mode: this.mode,
      journal: this.journal.map((entry) => ({ ...entry })),
      local: { ...this.store.local, ...this.overlay.local },
      global: { ...this.store.global, ...this.overlay.global },
      reads: [...this.reads],
    }
  }
}

/**
 * 构造一个受控变量作用域。
 *
 * @param {object} [options] - 见 {@link VariableScope} 构造参数。
 * @param {'preview'|'apply'} [options.mode] - `preview`（默认）不写回正式变量；`apply` 才提交。
 * @param {Record<string, string>} [options.local] - 正式局部变量存储。
 * @param {Record<string, string>} [options.global] - 正式全局变量存储。
 * @returns {VariableScope} 作用域对象。
 */
export function createVariableScope(options = {}) {
  return new VariableScope(options)
}

// --------------------------------------------------------------------------
// tokenizer（第 6.4 节：保留 tokenizer/parser，不用单次正则替换）
// --------------------------------------------------------------------------

/**
 * 词法单元。
 *
 * @typedef {object} MacroToken
 * @property {'text'|'macro'|'unclosed'} type - 单元类型。
 * @property {number} start - 起始下标（含）。
 * @property {number} end - 结束下标（含）。
 * @property {string} raw - 原文片段。
 */

/**
 * 找到与 `openIndex` 处 `{{` 配对的 `}}`，**按嵌套深度**计数。
 *
 * 内层 `{{` 会加深深度，因此 `{{a{{b}}c}}` 的外层闭合符是最后一个 `}}`。
 *
 * @param {string} text - 源文本。
 * @param {number} openIndex - `{{` 的起始下标。
 * @returns {number} `}}` 的起始下标；找不到时返回 `-1`。
 */
function findMacroEnd(text, openIndex) {
  let depth = 0
  let index = openIndex
  while (index < text.length) {
    if (text.startsWith('{{', index)) {
      depth += 1
      index += 2
      continue
    }
    if (text.startsWith('}}', index)) {
      depth -= 1
      if (depth === 0) return index
      index += 2
      continue
    }
    index += 1
  }
  return -1
}

/**
 * 把文本切成 `text` / `macro` / `unclosed` 三类单元。
 *
 * 与 `MacroLexer.js` 的关键一致性：
 * - `\{\{` **不**构成宏起始符（`MacroLexer.js:48-50`）——注意**原因不是反斜杠**：酒馆的
 *   词法器里根本没有「反斜杠转义 `{{`」这条规则，`\{\{` 之所以是纯文本，只是因为两个
 *   `{` 被反斜杠隔开、不构成相邻的 `{{`（`Plaintext` /(?:[^{]|\{(?!\{))+/ 与
 *   `PlaintextOpenBrace` /\{(?=\{\{)/ 都匹配不上）。因此 `\\{{char}}`（两个反斜杠）在
 *   酒馆里**是**一个宏，本模块也必须照此处理；
 * - 缺 `}}` 的宏是 `unclosed`（酒馆走错误恢复并原样保留，`MacroCstWalker.js:329-334`）。
 *
 * @param {string} text - 源文本。
 * @returns {MacroToken[]} 词法单元列表，按位置升序。
 */
export function tokenize(text) {
  const source = typeof text === 'string' ? text : ''
  /** @type {MacroToken[]} */
  const tokens = []
  let index = 0
  let plainStart = 0

  /**
   * 收束一段纯文本。
   * @param {number} end - 结束下标（不含）。
   * @returns {void}
   */
  const flush = (end) => {
    if (end > plainStart) {
      tokens.push({ type: 'text', start: plainStart, end: end - 1, raw: source.slice(plainStart, end) })
    }
  }

  while (index < source.length) {
    const open = source.indexOf('{{', index)
    if (open === -1) break
    const close = findMacroEnd(source, open)
    if (close === -1) {
      flush(open)
      tokens.push({ type: 'unclosed', start: open, end: source.length - 1, raw: source.slice(open) })
      plainStart = source.length
      index = source.length
      break
    }
    flush(open)
    tokens.push({ type: 'macro', start: open, end: close + 1, raw: source.slice(open, close + 2) })
    plainStart = close + 2
    index = close + 2
  }
  flush(source.length)
  return tokens
}

// --------------------------------------------------------------------------
// 宏体解析（标识符 / 参数 / 标志 / 变量简写）
// --------------------------------------------------------------------------

/**
 * 一个宏调用（解析产物）。
 *
 * @typedef {object} MacroCall
 * @property {'macro'|'variable'} kind - 普通宏或变量简写表达式。
 * @property {string} name - 宏名（原样大小写；变量简写时为变量名）。
 * @property {string[]} args - 无名参数（**已求值**，或 `if` 的原始文本）。
 * @property {string[]} rawArgs - 无名参数的**原文**。
 * @property {string} rawInner - `{{` 与 `}}` 之间的文本（嵌套宏已按需替换）。
 * @property {string} raw - 含花括号的原文。
 * @property {boolean} isClosing - 是否带 `/` 闭合标志。
 * @property {boolean} preserveWhitespace - 是否带 `#` 标志（作用域内容不自动 trim）。
 * @property {boolean} filterEnabled - 是否带 `>` 标志（启用 `|` 输出修饰符）。
 * @property {string[]} flags - 标志字符列表。
 * @property {string[]} filters - `>` 之后的输出修饰符名字。
 * @property {number} start - 在**原文**中的起始下标。
 * @property {number} end - 在**原文**中的结束下标（含）。
 * @property {number} innerStart - 宏体起始下标（原文坐标）。
 * @property {number} innerEnd - 宏体结束下标（含，原文坐标）。
 * @property {{isGlobal: boolean, name: string, operator: string|null, operand: string, operandIsMacro: boolean}|null} variableExpr - 变量简写表达式的结构。
 */

/**
 * 解析 `{{...}}` 的内部文本。
 *
 * 内部扫描器的行为对齐 `MacroLexer.js` 的模式定义：
 * - 前导标志 `[!?~#/]`（`MacroLexer.js:63`）；
 * - `>` 单独成 token，切换出管道语义（`:68`）；
 * - `//` 优先于标志，直接进入注释宏（`:186`）；
 * - 标识符必须**以字母开头**（`:8` 的 `IDENTIFIER_LEXER_PATTERN`）；
 * - 标识符之后必须是空白、`:`/`::`、`|` 或 `}}`（`:76` 的 `EndOfIdentifier`）；
 * - 参数分隔符 `::` 优先，单 `:` 也接受（`:83-84`）。
 *
 * @param {string} interior - `{{` 与 `}}` 之间的文本。
 * @param {number} bodyStart - 宏体在原文中的起始下标（用于定位诊断）。
 * @returns {MacroCall|null} 解析结果；无法解析时返回 `null`。
 */
function parseInterior(interior, bodyStart) {
  const source = typeof interior === 'string' ? interior : ''
  let index = 0

  /**
   * 跳过空白。
   * @returns {void}
   */
  const skipWhitespace = () => {
    while (index < source.length && /\s/.test(source[index])) index += 1
  }

  /** @type {string[]} */
  const flags = []
  /** @type {string[]} */
  const args = []
  /** @type {string[]} */
  const rawArgs = []
  /** @type {string[]} */
  const filters = []
  let isClosing = false
  let preserveWhitespace = false
  let filterEnabled = false
  let variableExpr = null
  let name = ''

  skipWhitespace()

  // `//` 注释宏：任何参数都被吞掉（core-macros.js:282-298）。
  if (source.startsWith('//', index)) {
    return {
      kind: 'macro',
      name: '//',
      args: [],
      rawArgs: [],
      rawInner: source.slice(index),
      raw: `{{${source}}}`,
      isClosing: false,
      preserveWhitespace: false,
      filterEnabled: false,
      flags: [],
      filters: [],
      start: bodyStart - 2,
      end: bodyStart + source.length + 1,
      innerStart: bodyStart,
      innerEnd: bodyStart + source.length - 1,
      variableExpr: null,
    }
  }

  // 前导标志。
  while (index < source.length && '!?~#/'.includes(source[index])) {
    const flag = source[index]
    flags.push(flag)
    if (flag === '/') isClosing = true
    if (flag === '#') preserveWhitespace = true
    index += 1
    skipWhitespace()
  }

  if (index < source.length && source[index] === '>') {
    filterEnabled = true
    index += 1
    skipWhitespace()
  }

  // 变量简写：`.name` / `$name`（MacroLexer.js:104-106）。
  if (index < source.length && (source[index] === '.' || source[index] === '$')) {
    const isGlobal = source[index] === '$'
    index += 1
    const nameStart = index
    while (index < source.length && /[\w-]/.test(source[index])) index += 1
    // 名字**必须以词字符结尾**（`MacroLexer.js:26` 的 `MACRO_VARIABLE_SHORTHAND_PATTERN`
    // 是 `[a-zA-Z](?:[\w\-_]*[\w])?`，正则在贪婪后必须回溯到词字符，`--` / `-=` 里的
    // `-` 不属于名字）。贪婪扫描会把结尾的 `-` 一起吃进来：`{{.x--}}` 于是得到名字 `x--`、
    // 判定为非法，整条变量简写连同 `--` 一起退化成 `SYNTAX_ERROR`、原文吐进提示词。
    // 这里按酒馆的语义回退结尾的 `-`，把 `--` / `-=` 留给下面的运算符表。
    while (index > nameStart && source[index - 1] === '-') index -= 1
    const varName = source.slice(nameStart, index)
    if (varName === '' || !VARIABLE_NAME_PATTERN.test(varName)) return null
    skipWhitespace()
    let operator = null
    let operand = ''
    let operandIsMacro = false
    for (const candidate of VARIABLE_OPERATORS) {
      if (source.startsWith(candidate, index)) {
        operator = candidate
        index += candidate.length
        skipWhitespace()
        break
      }
    }
    if (operator !== null) {
      const operandText = source.slice(index).trim()
      operandIsMacro = operandText.includes('{{')
      operand = operandText
    } else if (source.slice(index).trim() !== '') {
      // 没有运算符时，名字之后**只能**是空白。剩下的 `-`、`.y` 之类既不是名字也不是
      // 运算符，酒馆的词法会落到 ModePopper 并以解析错误收场（`MacroLexer.js:276-278`），
      // 因此这里同样返回 `null`，不能把尾巴静默丢掉。
      return null
    }
    return {
      kind: 'variable',
      name: varName,
      args: [],
      rawArgs: [],
      rawInner: source,
      raw: `{{${source}}}`,
      isClosing: false,
      preserveWhitespace,
      filterEnabled,
      flags,
      filters,
      start: bodyStart - 2,
      end: bodyStart + source.length + 1,
      innerStart: bodyStart,
      innerEnd: bodyStart + source.length - 1,
      variableExpr: { isGlobal, name: varName, operator, operand, operandIsMacro },
    }
  }

  // 标识符。
  const nameMatch = /^[a-zA-Z][\w-]*/.exec(source.slice(index))
  if (!nameMatch) return null
  name = nameMatch[0]
  index += name.length
  skipWhitespace()

  // 参数：`::` 优先，单 `:` 亦接受；`|` 之后的进入输出修饰符。
  /** @type {string[]} */
  const segments = []
  let buffer = ''
  let inQuote = false
  let hadSeparator = false

  while (index < source.length) {
    if (source.startsWith('{{', index)) {
      // 嵌套宏在参数里是**独立的取值片段**，因此它自己构成一段：
      // `{{random::{{char}}::{{user}}}}` 的两段分别是 `{{char}}` 与 `{{user}}`，
      // 而不是被拼成一段（`MacroCstWalker.js:396-436` 把嵌套宏先求值再作为参数）。
      if (buffer.trim() !== '') {
        segments.push(buffer)
        hadSeparator = true
      }
      const nestedEnd = findMacroEnd(source, index)
      if (nestedEnd === -1) {
        // 嵌套宏没闭合：剩余内容整体作为一段，交给后续诊断。
        segments.push(source.slice(index))
        hadSeparator = true
        buffer = ''
        index = source.length
        break
      }
      segments.push(source.slice(index, nestedEnd + 2))
      hadSeparator = true
      buffer = ''
      index = nestedEnd + 2
      continue
    }
    const char = source[index]
    if (char === '"') inQuote = !inQuote
    if (!inQuote && char === '|' && source[index - 1] !== '\\') {
      segments.push(buffer)
      hadSeparator = true
      buffer = ''
      index += 1
      // 收集输出修饰符名字。
      const rest = source.slice(index)
      const filterName = /^\s*([a-zA-Z][\w-]*)/.exec(rest)
      if (filterName) {
        filters.push(filterName[1])
        index += filterName[0].length
      }
      continue
    }
    if (!inQuote && source.startsWith('::', index)) {
      segments.push(buffer)
      hadSeparator = true
      buffer = ''
      index += 2
      continue
    }
    if (!inQuote && char === ':' && buffer.trim() === '') {
      // 单 `:` 只在**引导位置**当分隔符（`{{random:a::b::c}}` 的写法，core-macros.js:412-413）。
      // 参数中间的单 `:` 是内容本身——例如 `{{datetimeformat::HH:mm}}` 里的冒号，
      // 若在这里切分就会把 `mm` 变成第二个参数。
      segments.push(buffer)
      hadSeparator = true
      buffer = ''
      index += 1
      continue
    }
    buffer += char
    index += 1
  }
  segments.push(buffer)

  if (hadSeparator) {
    // `::` 形态：首个分隔符之前的片段是**引导文本**（例如 `{{if::x}}` 里的空串）。
    const leading = segments[0].trim()
    const rest = segments.slice(1)
    for (const segment of rest) {
      rawArgs.push(segment.trim())
      args.push(segment.trim())
    }
    if (leading !== '') {
      rawArgs.unshift(leading)
      args.unshift(leading)
    }
  } else {
    // 无分隔符：整段是**一个**空格分隔的无名参数；空则无参数。
    const spaced = segments[0].trim()
    if (spaced !== '') {
      rawArgs.push(spaced)
      args.push(spaced)
    }
  }

  return {
    kind: 'macro',
    name,
    args,
    rawArgs,
    rawInner: source,
    raw: `{{${source}}}`,
    isClosing,
    preserveWhitespace,
    filterEnabled,
    flags,
    filters,
    start: bodyStart - 2,
    end: bodyStart + source.length + 1,
    innerStart: bodyStart,
    innerEnd: bodyStart + source.length - 1,
    variableExpr,
  }
}

/**
 * 解析一棵 CST。
 *
 * CST 节点：
 * - `{type:'text', start, end, raw}`：纯文本；
 * - `{type:'macro', call, args, children, elseIndex, close, contentStart, contentEnd, unclosed}`：
 *   宏节点。`children` 是作用域内容里的子节点；`close` 是闭合标签的位置信息。
 *   嵌套超过 {@link MAX_MACRO_NESTING_DEPTH} 层的节点额外带 `depthLimited: true`，
 *   求值器对它**不求值**，直接返回 `spanText`（整段原文）。
 *
 * 作用域配对规则**逐条对齐** `MacroCstWalker.js:1140-1255`：
 * 只处理**最外层**配对（内层在父级作用域内容里再解析）、闭合标签大小写不敏感、
 * 没有匹配的闭合标签 `keepRaw` 原样保留。
 *
 * @param {string} text - 源文本。
 * @returns {{nodes: Array<object>, diagnostics: Array<{code: string, macro: string, position: number, detail: string}>}} CST 与解析期诊断。
 */
export function parse(text) {
  const source = typeof text === 'string' ? text : ''
  const tokens = tokenize(source)
  /** @type {Array<{code: string, macro: string, position: number, detail: string}>} */
  const diagnostics = []

  /**
   * 在 token 区间 `[from, to)` 上构造节点。
   * @param {number} from - 起始 token 下标（含）。
   * @param {number} to - 结束 token 下标（不含）。
   * @param {number} contextOffset - 该区间的原文偏移（作用域内容用）。
   * @param {number} [nestingDepth] - 当前嵌套层数（根为 0），用于
   *   {@link MAX_MACRO_NESTING_DEPTH} 的深度闸门。**不能**叫 `depth`：本函数体里
   *   `let depth` 是闭合标签配对用的深度计数器，会把参数遮蔽掉。
   * @returns {Array<object>} 节点列表。
   */
  const build = (from, to, contextOffset, nestingDepth = 0) => {
    /** @type {Array<object>} */
    const nodes = []
    let index = from
    while (index < to) {
      const token = tokens[index]
      if (token.type === 'text') {
        nodes.push({ type: 'text', start: token.start, end: token.end, raw: token.raw })
        index += 1
        continue
      }
      if (token.type === 'unclosed') {
        diagnostics.push({
          code: MACRO_DIAGNOSTIC_CODES.SYNTAX_ERROR,
          macro: '',
          position: contextOffset + token.start,
          detail: `宏缺少 "}}" 闭合符，已原样保留：${excerpt(token.raw)}`,
        })
        nodes.push({ type: 'text', start: token.start, end: token.end, raw: token.raw })
        index += 1
        continue
      }

      const interior = source.slice(token.start + 2, token.end - 1)
      const call = parseInterior(interior, token.start + 2)
      if (call === null) {
        diagnostics.push({
          code: MACRO_DIAGNOSTIC_CODES.SYNTAX_ERROR,
          macro: '',
          position: contextOffset + token.start,
          detail: `宏语法非法，已原样保留：${excerpt(token.raw)}`,
        })
        nodes.push({ type: 'text', start: token.start, end: token.end, raw: token.raw })
        index += 1
        continue
      }
      call.start = contextOffset + token.start
      call.end = contextOffset + token.end
      call.innerStart = contextOffset + token.start + 2
      call.innerEnd = contextOffset + token.end - 1

      if (call.isClosing) {
        diagnostics.push({
          code: MACRO_DIAGNOSTIC_CODES.UNMATCHED_CLOSE,
          macro: call.name,
          position: call.start,
          detail: `闭合标签 {{/${call.name}}} 没有匹配的开启标签，已原样保留`,
        })
        nodes.push({ type: 'text', start: token.start, end: token.end, raw: token.raw })
        index += 1
        continue
      }

      // 找配对闭合标签（大小写不敏感，允许中间嵌套）。
      let depth = 0
      let closeIndex = -1
      for (let cursor = index + 1; cursor < to; cursor += 1) {
        const candidate = tokens[cursor]
        if (candidate.type !== 'macro') continue
        const candidateInterior = source.slice(candidate.start + 2, candidate.end - 1)
        const candidateCall = parseInterior(candidateInterior, candidate.start + 2)
        if (candidateCall === null) continue
        if (candidateCall.name.toLowerCase() !== call.name.toLowerCase()) continue
        if (candidateCall.isClosing) {
          if (depth === 0) {
            closeIndex = cursor
            break
          }
          depth -= 1
        } else {
          depth += 1
        }
      }

      if (closeIndex === -1) {
        nodes.push({
          type: 'macro',
          call,
          args: call.args,
          children: [],
          elseIndex: -1,
          close: null,
          contentStart: null,
          contentEnd: null,
          unclosed: true,
          spanText: source.slice(token.start),
        })
        index += 1
        continue
      }

      const closingToken = tokens[closeIndex]

      // 深度闸门：不再下潜，整段（含闭合标签）原文保留并记诊断。没有它，几千层嵌套
      // 会让 `build` 的递归抛 `RangeError`，异常穿出 `parse` / `expand`。
      if (nestingDepth >= MAX_MACRO_NESTING_DEPTH) {
        diagnostics.push({
          code: MACRO_DIAGNOSTIC_CODES.NESTING_TOO_DEEP,
          macro: call.name,
          position: contextOffset + token.start,
          detail: `宏嵌套超过 ${MAX_MACRO_NESTING_DEPTH} 层，{{${call.name}}}…{{/${call.name}}} 已整段原文保留`,
        })
        nodes.push({
          type: 'macro',
          call,
          args: call.args,
          children: [],
          elseIndex: -1,
          close: null,
          contentStart: null,
          contentEnd: null,
          unclosed: false,
          depthLimited: true,
          spanText: source.slice(token.start, closingToken.end + 1),
        })
        index = closeIndex + 1
        continue
      }

      const children = build(index + 1, closeIndex, contextOffset, nestingDepth + 1)
      /** @type {number} */
      let elseIndex = -1
      for (let cursor = 0; cursor < children.length; cursor += 1) {
        const child = children[cursor]
        if (child.type === 'macro' && String(child.call.name).toLowerCase() === 'else') {
          elseIndex = cursor
          break
        }
      }
      nodes.push({
        type: 'macro',
        call,
        args: call.args,
        children,
        elseIndex,
        close: {
          start: contextOffset + closingToken.start,
          end: contextOffset + closingToken.end,
          raw: closingToken.raw,
        },
        contentStart: contextOffset + token.end + 1,
        contentEnd: contextOffset + closingToken.start - 1,
        unclosed: false,
        spanText: source.slice(token.start, closingToken.end + 1),
      })
      index = closeIndex + 1
    }
    return nodes
  }

  return { nodes: build(0, tokens.length, 0), diagnostics }
}

// --------------------------------------------------------------------------
// 预处理器与后处理器（顺序与酒馆一致）
// --------------------------------------------------------------------------

/**
 * 运行预处理器。
 *
 * 顺序按 `MacroEngine.js:278-293` 的 priority 升序：
 * 1. priority 10：`{{time_UTC±N}}` → `{{time::UTC±N}}`（`:279`）；
 * 2. priority 20：`<USER>` / `<BOT>` / `<CHAR>` / `<GROUP>` / `<CHARIFNOTGROUP>`
 *    → 对应宏（`:287-291`，大小写不敏感）。
 *
 * **注意**：`<BOT>` / `<CHAR>` 都映射到 `char`，`<CHARIFNOTGROUP>` 映射到 `charIfNotGroup`
 * ——逐字照抄酒馆，不做「更合理」的改动。
 *
 * @param {string} text - 原始文本。
 * @returns {string} 预处理后的文本。
 */
export function runPreProcessors(text) {
  const source = typeof text === 'string' ? text : ''
  return source
    .replace(LEGACY_TIME_PATTERN, (_match, offset) => `{{time::${offset}}}`)
    .replace(/<USER>/gi, '{{user}}')
    .replace(/<BOT>/gi, '{{char}}')
    .replace(/<CHAR>/gi, '{{char}}')
    .replace(/<GROUP>/gi, '{{group}}')
    .replace(/<CHARIFNOTGROUP>/gi, '{{charIfNotGroup}}')
}

/**
 * 运行后处理器。
 *
 * 顺序按 `MacroEngine.js:299-323` 的 priority 升序：
 * 1. priority 10：`\{` → `{`、`\}` → `}`（`:306`）；
 * 2. priority 20：删除 `{{trim}}` 及其两侧换行（`:314`）；
 * 3. priority 30：清除残留 `ELSE_MARKER`（`:320`）。
 *
 * @param {string} text - 求值后的文本。
 * @returns {string} 后处理后的文本。
 */
export function runPostProcessors(text) {
  const source = typeof text === 'string' ? text : ''
  return source
    .replace(/\\([{}])/g, '$1')
    .replace(TRIM_POSTPROCESS_PATTERN, '')
    .replaceAll(ELSE_MARKER, '')
}

// --------------------------------------------------------------------------
// 可确定宏：空值行为表 + 求值
// --------------------------------------------------------------------------

/**
 * **固定空值行为**表。
 *
 * 键是宏名（小写），值是环境里**没有**该取值时的展开结果。这张表就是第 6.4 节
 * 「固定空值行为」的落地点：行为写死在代码里，测试逐条断言。
 *
 * | 取值 | 含义 | 例子 |
 * |---|---|---|
 * | `''` | 展开成**空串** | `{{user}}`、`{{char}}`、角色卡字段、聊天记录 |
 * | `'false'` | 展开成字符串 `'false'` | `{{hasvar::x}}`（`variable-macros.js:133-135`） |
 * | `'just now'` | 固定字面量 | `{{idleDuration}}`（`time-macros.js:150`） |
 * | `null` | **不是**可确定宏：走 `missing` / `blocked` | 脚本宏与未知宏 |
 *
 * @type {Readonly<Record<string, string>>}
 */
const MISSING_BEHAVIOR_TABLE = {
  ...Object.fromEntries(
    // 先用**空串**补齐每个已实现宏的权威取值键（含别名指向的主名），
    // 再让下面的例外覆盖——这样「已实现 ⇒ 有空值行为」是构造出来的，不是手工维护的。
    [...DETERMINISTIC_MACROS, ...STATEFUL_MACROS].map((name) => {
      const lower = name.toLowerCase()
      return [MACRO_ALIASES[lower] ?? lower, '']
    }),
  ),
  // ---- 例外（不是空串）----
  // 工具与空白
  space: ' ',
  newline: '\n',
  // 采样与长度：环境未给上限时按「酒馆已连接后端」的非空数字串处理
  maxprompt: '4096',
  maxcontext: '8192',
  maxresponse: '512',
  // 会话状态：`isMobile` 恒为 'true' / 'false'（env-macros.js:203）
  ismobile: 'false',
  // 时间与日期：`moment` 的 Invalid date（time-macros.js:82）；`idleDuration` 的
  // 固定字面量 'just now'（time-macros.js:150）
  datetimeformat: 'Invalid date',
  idleduration: 'just now',
  // 变量读写：`hasvar` 系列不存在时返回字符串 'false'（variable-macros.js:133-135）
  hasvar: 'false',
  hasglobalvar: 'false',
}

// 别名与主名共享同一条空值行为（MacroRegistry.js:215-217）。
for (const [alias, canonical] of Object.entries(MACRO_ALIASES)) {
  if (Object.prototype.hasOwnProperty.call(MISSING_BEHAVIOR_TABLE, canonical)) {
    MISSING_BEHAVIOR_TABLE[alias] = MISSING_BEHAVIOR_TABLE[canonical]
  }
}

/**
 * **固定空值行为**表（只读视图）。
 *
 * 键统一是小写宏名（宏名大小写不敏感）；别名与主名同值。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const MISSING_BEHAVIOR = Object.freeze({ ...MISSING_BEHAVIOR_TABLE })

/**
 * 环境里**扁平字符串映射**用的键前缀。
 *
 * 约定：`environment.macroValues` 是权威取值表；没有它时，
 * {@link deriveMacroValues} 会从结构化字段推导。结构化字段的读取路径写在这里，
 * 便于「哪些字段支撑哪些宏」被逐条审计。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const MACRO_VALUE_PATHS = Object.freeze({
  user: 'author.name',
  char: 'focusCharacter.name',
  charDescription: 'focusCharacter.description',
  charPersonality: 'focusCharacter.personality',
  scenario: 'scene',
  persona: 'persona.description',
  pov: 'pov.name',
  speaker: 'speaker.name',
  lastusermessage: 'lastUserMessage',
})

/**
 * 按 `char` 是否等于焦点角色推导群组名（`MacroEnvBuilder.js:189-210` 的语义）。
 *
 * - 群聊（`isGroup` 且成员非空）：`group` = 成员名拼接；`notChar` = 作者 + 成员；
 * - 单聊：`group` = 焦点角色名（`MacroEnvBuilder.js:194`）；`notChar` = 作者名。
 *
 * @param {object} environment - 宏环境。
 * @returns {{group: string, notChar: string, separator: string}} 推导结果。
 */
function deriveGroupValues(environment) {
  const separator = typeof environment?.groupSeparator === 'string' && environment.groupSeparator !== ''
    ? environment.groupSeparator
    : ', '
  const author = normalizeValue(environment?.author?.name)
  const charName = normalizeValue(environment?.focusCharacter?.name)
  const members = Array.isArray(environment?.groupMembers) ? environment.groupMembers.map(normalizeValue) : []
  if (Boolean(environment?.isGroup) && members.length > 0) {
    return {
      group: members.join(separator),
      notChar: [author, ...members].filter((item) => item !== '').join(separator),
      separator,
    }
  }
  return { group: charName, notChar: author, separator }
}

/**
 * 由结构化环境推导宏名 → 取值。
 *
 * 语义与 `preset-compile.js` 的 `macroValuesOf` **一致**（本模块不 import 它，避免与
 * 生成顺序耦合）：
 *
 * | 宏 | 取值 | 酒馆依据 |
 * |---|---|---|
 * | `user` | 作者 Persona 名 | `env-macros.js:16`（`name1`） |
 * | `char` | 焦点角色名 | `env-macros.js:23`（`name2`） |
 * | `group` / `groupNotMuted` / `charIfNotGroup` | 群聊=成员；单聊=焦点角色名 | `env-macros.js:30-42`、`MacroEnvBuilder.js:194` |
 * | `notChar` | 群聊=作者+成员；单聊=作者名 | `env-macros.js:45`、`MacroEnvBuilder.js:137` |
 * | `persona` | Persona **描述** | `env-macros.js:91` |
 * | `description` / `personality` / `scenario` | 焦点角色字段与场景 | `env-macros.js:67-88` |
 * | `time` / `date` | 时间快照 | `time-macros.js:11`、`:41` |
 * | `lastUserMessage` / `lastMessage` / `lastMessageId` | 聊天记录快照 | `chat-macros.js:9-28` |
 *
 * **插件新增**（酒馆没有）：只有 `pov`（视角角色名）与 `speaker`（当前发言者名）。
 * 两者都**不**从 `char` 推导——这是第 6.4 节的硬要求。
 * （`lastUserMessage` **不是**插件字段：它是酒馆自带宏，`chat-macros.js:24`。）
 *
 * 返回值统一用**小写键**：宏名大小写不敏感，查找键也是小写。
 *
 * @param {object} environment - 宏环境。
 * @returns {Record<string, string>} 宏名（小写）→ 取值。
 */
export function deriveMacroValues(environment) {
  const env = isPlainObject(environment) ? environment : {}
  const { group, notChar } = deriveGroupValues(env)
  const description = normalizeValue(env.focusCharacter?.description)
  const personality = normalizeValue(env.focusCharacter?.personality)
  const scenario = normalizeValue(env.scene)
  const time = isPlainObject(env.time) ? env.time : {}
  const instruct = isPlainObject(env.instruct) ? env.instruct : {}
  const instructEnabled = Boolean(instruct.enabled)

  /** @type {Record<string, string>} */
  const values = {
    user: normalizeValue(env.author?.name),
    char: normalizeValue(env.focusCharacter?.name),
    group,
    groupNotMuted: group,
    charIfNotGroup: group,
    notChar,
    persona: normalizeValue(env.persona?.description),
    description,
    charDescription: description,
    personality,
    charPersonality: personality,
    scenario,
    charScenario: scenario,
    time: normalizeValue(time.text),
    date: normalizeValue(time.date),
    pov: normalizeValue(env.pov?.name),
    speaker: normalizeValue(env.speaker?.name),
    lastusermessage: normalizeValue(env.lastUserMessage),
    original: normalizeValue(env.original),
    input: normalizeValue(env.input),
    model: normalizeValue(env.model),
    isMobile: env.isMobile === undefined ? 'false' : String(Boolean(env.isMobile)),
    maxPrompt: env.maxPromptTokens === undefined ? '4096' : String(env.maxPromptTokens),
    maxPromptTokens: env.maxPromptTokens === undefined ? '4096' : String(env.maxPromptTokens),
    maxContext: env.maxContextTokens === undefined ? '8192' : String(env.maxContextTokens),
    maxContextTokens: env.maxContextTokens === undefined ? '8192' : String(env.maxContextTokens),
    maxResponse: env.maxResponseTokens === undefined ? '512' : String(env.maxResponseTokens),
    maxResponseTokens: env.maxResponseTokens === undefined ? '512' : String(env.maxResponseTokens),
    lastGenerationType: normalizeValue(env.lastGenerationType),
    // `defaultSystemPrompt` 由 `power_user.sysprompt.content` 取值，且要求 sysprompt 启用
    // （instruct-macros.js:57 的 `sysEnabled`）；`systemPrompt` 额外允许角色卡覆盖
    // （`prefer_character_prompt` 时返回 `env.character.charPrompt`）。
    defaultSystemPrompt: instruct.syspromptEnabled === false ? '' : normalizeValue(instruct.defaultSystemPrompt),
    systemPrompt: instruct.syspromptEnabled === false
      ? ''
      : (instruct.preferCharacterPrompt && env.focusCharacter?.systemPrompt
        ? normalizeValue(env.focusCharacter.systemPrompt)
        : normalizeValue(instruct.defaultSystemPrompt)),
    // 上下文模板宏：`exampleSeparator` / `chatStart` 的 `isEnabled` 恒为真
    // （instruct-macros.js:74、:75），所以与 instruct 开关无关。
    exampleSeparator: normalizeValue(instruct.exampleSeparator),
    chatStart: normalizeValue(instruct.chatStart),
  }

  // 指令模式：未启用时全部为空串（instruct-macros.js 的 isEnabled 判据）。
  /** @type {Record<string, string>} */
  const instructNames = {
    instructStoryStringPrefix: 'story_string_prefix',
    instructStoryStringSuffix: 'story_string_suffix',
    instructUserPrefix: 'input_sequence',
    instructInput: 'input_sequence',
    instructUserSuffix: 'input_suffix',
    instructAssistantPrefix: 'output_sequence',
    instructOutput: 'output_sequence',
    instructAssistantSuffix: 'output_suffix',
    instructSeparator: 'output_suffix',
    instructSystemPrefix: 'system_sequence',
    instructSystemSuffix: 'system_suffix',
    instructFirstAssistantPrefix: 'first_output_sequence',
    instructFirstOutputPrefix: 'first_output_sequence',
    instructLastAssistantPrefix: 'last_output_sequence',
    instructLastOutputPrefix: 'last_output_sequence',
    instructStop: 'stop_sequence',
    instructUserFiller: 'user_alignment_message',
    instructSystemInstructionPrefix: 'last_system_sequence',
    instructFirstUserPrefix: 'first_input_sequence',
    instructLastUserPrefix: 'last_input_sequence',
    // 别名（instruct-macros.js:53-54）指向与主名完全相同的取值。
    instructFirstInput: 'first_input_sequence',
    instructLastInput: 'last_input_sequence',
  }
  for (const [macroName, key] of Object.entries(instructNames)) {
    values[macroName.toLowerCase()] = instructEnabled ? normalizeValue(instruct[key]) : ''
  }

  // 角色卡补充字段。
  for (const [macroName, value] of Object.entries({
    charPrompt: env.focusCharacter?.systemPrompt,
    charInstruction: env.focusCharacter?.jailbreak,
    charDepthPrompt: env.focusCharacter?.depthPrompt,
    charCreatorNotes: env.focusCharacter?.creatorNotes,
    creatorNotes: env.focusCharacter?.creatorNotes,
    charFirstMessage: env.focusCharacter?.firstMessage,
    greeting: env.focusCharacter?.firstMessage,
    charVersion: env.focusCharacter?.version,
    version: env.focusCharacter?.version,
    char_version: env.focusCharacter?.version,
    mesExamplesRaw: env.focusCharacter?.mesExamplesRaw,
    mesExamples: env.focusCharacter?.mesExamples,
  })) {
    if (value !== undefined && value !== null && value !== '') values[macroName] = normalizeValue(value)
  }

  // 聊天记录。
  const chat = Array.isArray(env.chat) ? env.chat : []
  const lastMessage = chat.length > 0 ? chat[chat.length - 1] : null
  if (lastMessage) {
    values.lastmessage = normalizeValue(lastMessage.content ?? lastMessage.mes)
    values.lastmessageid = String(chat.length - 1)
    values.lastswipeid = String(Array.isArray(lastMessage.swipes) ? lastMessage.swipes.length : 1)
    values.currentswipeid = String(Number(lastMessage.swipe_id ?? 0) + 1)
  }
  values.allchatrange = chat.length > 0 ? `0-${chat.length - 1}` : ''
  const userMessages = chat.filter((item) => item?.isUser === true || item?.is_user === true)
  const charMessages = chat.filter((item) => item?.isUser !== true && item?.is_user !== true)
  if (userMessages.length > 0) values.lastusermessage = normalizeValue(userMessages[userMessages.length - 1].content ?? userMessages[userMessages.length - 1].mes)
  if (charMessages.length > 0) values.lastcharmessage = normalizeValue(charMessages[charMessages.length - 1].content ?? charMessages[charMessages.length - 1].mes)
  if (env.lastInContextMessageId !== undefined) values.firstIncludedMessageId = String(env.lastInContextMessageId)
  if (env.firstDisplayedMessageId !== undefined) values.firstDisplayedMessageId = String(env.firstDisplayedMessageId)

  return values
}

/**
 * 汇总本次求值要用的宏取值表。
 *
 * 查找顺序：`environment.macroValues` 优先（由 `preset-compile.js` 的 `buildMacroEnvironment`
 * 产出，是权威表），其后是 {@link deriveMacroValues} 的推导值，最后是
 * `environment.macroValues` 里**显式为 `undefined` 的键不覆盖**。
 *
 * @param {object} environment - 宏环境。
 * @returns {Record<string, string>} 宏名 → 取值。
 */
export function resolveMacroValues(environment) {
  const derived = deriveMacroValues(environment)
  const explicit = isPlainObject(environment?.macroValues) ? environment.macroValues : {}
  /** @type {Record<string, string>} */
  const merged = {}
  // 先把**每一个已实现宏**的权威取值键补齐（含别名指向的主名）。
  // 这样 `{{mesExamples}}` 这类「已实现但本次无值」的宏走固定空值行为（EMPTY_VALUE），
  // 而不是被误判成未知宏（UNKNOWN_MACRO）——两者的诊断与语义不同。
  for (const name of [...DETERMINISTIC_MACROS, ...STATEFUL_MACROS]) {
    const lower = name.toLowerCase()
    const canonical = MACRO_ALIASES[lower] ?? lower
    // 取值表**统一用小写键**：宏名大小写不敏感（MacroEngine.js 用 `name.toLowerCase()`
    // 查注册表），求值时的查找键也是小写。
    if (!Object.prototype.hasOwnProperty.call(merged, canonical)) merged[canonical] = ''
  }
  for (const [name, value] of Object.entries(derived)) {
    merged[name.toLowerCase()] = normalizeValue(value)
  }
  for (const [name, value] of Object.entries(explicit)) {
    merged[name.toLowerCase()] = normalizeValue(value)
  }
  return merged
}

/**
 * 求一个**可确定替换**宏。
 *
 * @param {MacroCall} call - 宏调用。
 * @param {object} runtime - 求值运行时。
 * @returns {{handled: boolean, value: string}} `handled=false` 表示不是可确定宏。
 */
function evaluateDeterministic(call, runtime) {
  const rawName = call.name.toLowerCase()
  // 别名指向同一个 MacroDefinition（MacroRegistry.js:215-217），因此取值必须与主名一致。
  const name = MACRO_ALIASES[rawName] ?? rawName
  const values = runtime.values
  const first = call.args.length > 0 ? call.args[0] : ''

  // 需要参数计算的工具宏。
  if (name === 'space') return { handled: true, value: ' '.repeat(Number(first || '1')) }
  if (name === 'newline') return { handled: true, value: '\n'.repeat(Number(first || '1')) }
  if (name === 'noop') return { handled: true, value: '' }
  if (name === 'reverse') return { handled: true, value: Array.from(first).reverse().join('') }
  if (name === 'banned') return { handled: true, value: '' }
  if (name === 'outlet') {
    const key = first.trim()
    const outlets = isPlainObject(runtime.environment?.outlets) ? runtime.environment.outlets : {}
    // 只认**自有**键：`outlets` 是普通对象，`outlets['constructor']` / `['toString']`
    // 会沿原型链取到原生函数，`normalizeValue` 于是把
    // `function Object() { [native code] }` 当成出口内容写进提示词。
    return {
      handled: true,
      value: Object.prototype.hasOwnProperty.call(outlets, key) ? normalizeValue(outlets[key]) : '',
    }
  }
  if (name === 'if') return { handled: true, value: evaluateIf(call, runtime) }
  if (name === 'else') return { handled: true, value: ELSE_MARKER }
  if (name === 'trim') {
    // 非作用域：返回字面量 `{{trim}}`，交给后处理器删除并吃掉两侧换行
    // （core-macros.js:92、MacroEngine.js:314）。作用域形态在 evaluateNode 里处理。
    runtime.diagnostics.push({
      code: MACRO_DIAGNOSTIC_CODES.TRIM_POSTPROCESSED,
      macro: 'trim',
      position: call.start,
      detail: '非作用域 {{trim}} 由后处理器删除并连带吃掉两侧换行',
    })
    return { handled: true, value: '{{trim}}' }
  }

  // 旧式时间偏移 `{{time::UTC+8}}`（预处理阶段已把 `{{time_UTC+8}}` 改写成它）。
  if (name === 'time' && call.args.length > 0) {
    const offset = /^UTC([+-]\d+)$/i.exec(first.trim())
    if (offset) {
      const minutes = Number(offset[1]) * 60
      return { handled: true, value: formatTimeSnapshot(runtime, minutes) }
    }
  }

  // 需要时间快照计算的宏。
  if (name === 'isotime' || name === 'isodate' || name === 'weekday' || name === 'datetimeformat') {
    const base = timeParts(runtime)
    if (base === null) return { handled: true, value: name === 'datetimeformat' ? 'Invalid date' : '' }
    if (name === 'isotime') return { handled: true, value: `${pad2(base.hour)}:${pad2(base.minute)}` }
    if (name === 'isodate') return { handled: true, value: `${base.year}-${pad2(base.month)}-${pad2(base.day)}` }
    if (name === 'weekday') return { handled: true, value: WEEKDAY_NAMES[base.weekday] }
    return { handled: true, value: formatMomentLike(base, first) }
  }

  // `{{original}}` 是**一次性**取值：首次调用返回原文，之后恒为空串
  // （MacroEnvBuilder.js:144-151 的闭包语义）。
  if (name === 'original') {
    if (runtime.originalConsumed) return { handled: true, value: '' }
    runtime.originalConsumed = true
    return { handled: true, value: normalizeValue(values.original) }
  }

  // 参数化角色卡字段：`{{charFirstMessage::1}}` 取 alternateGreetings[0]。
  if (name === 'charfirstmessage') {
    const index = Number(first || '0')
    const greetings = runtime.environment?.focusCharacter?.alternateGreetings
    if (Number.isFinite(index) && index >= 1 && Array.isArray(greetings) && greetings.length >= index) {
      return { handled: true, value: normalizeValue(greetings[index - 1]) }
    }
    return { handled: true, value: values[name] ?? '' }
  }

  if (Object.prototype.hasOwnProperty.call(values, name)) {
    return { handled: true, value: normalizeValue(values[name]) }
  }
  if (Object.prototype.hasOwnProperty.call(MISSING_BEHAVIOR, name)) {
    return { handled: true, value: MISSING_BEHAVIOR[name] }
  }
  return { handled: false, value: '' }
}

/**
 * 星期名（`moment().format('dddd')` 的等价英文形式，不随运行环境语言漂移）。
 *
 * @type {Readonly<string[]>}
 */
const WEEKDAY_NAMES = Object.freeze([
  'Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday',
])

/**
 * 两位补零。
 *
 * @param {number} value - 数值。
 * @returns {string} 补零后的字符串。
 */
function pad2(value) {
  return String(value).padStart(2, '0')
}

/**
 * 从时间快照取出 UTC 分量。
 *
 * 快照来源按优先级：`runtime.now`（注入的 `Date` / ISO 串）→ `environment.time.iso`。
 * **没有**注入时返回 `null`，时间类宏按固定空值行为展开并记
 * `TIME_SNAPSHOT_MISSING`——本模块从不读系统时钟。
 *
 * @param {object} runtime - 求值运行时。
 * @returns {{year: number, month: number, day: number, hour: number, minute: number, weekday: number, epoch: number}|null} 时间分量。
 */
function timeParts(runtime) {
  let iso = ''
  if (runtime.now instanceof Date) iso = runtime.now.toISOString()
  else if (typeof runtime.now === 'string' && runtime.now.trim() !== '') iso = runtime.now.trim()
  else if (isPlainObject(runtime.environment?.time) && typeof runtime.environment.time.iso === 'string') {
    iso = runtime.environment.time.iso
  }
  if (iso === '') {
    if (!runtime.diagnostics.some((item) => item.code === MACRO_DIAGNOSTIC_CODES.TIME_SNAPSHOT_MISSING)) {
      runtime.diagnostics.push({
        code: MACRO_DIAGNOSTIC_CODES.TIME_SNAPSHOT_MISSING,
        macro: '',
        position: 0,
        detail: '环境与 options 都没有提供时间快照，时间类宏按固定空值行为展开（本模块从不读系统时钟）',
      })
    }
    return null
  }
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return null
  return {
    year: parsed.getUTCFullYear(),
    month: parsed.getUTCMonth() + 1,
    day: parsed.getUTCDate(),
    hour: parsed.getUTCHours(),
    minute: parsed.getUTCMinutes(),
    weekday: parsed.getUTCDay(),
    epoch: parsed.getTime(),
  }
}

/**
 * 按分钟偏移格式化时间。
 *
 * @param {object} runtime - 求值运行时。
 * @param {number} offsetMinutes - UTC 偏移（分钟）。
 * @returns {string} `HH:MM`；没有快照时为空串。
 */
function formatTimeSnapshot(runtime, offsetMinutes) {
  const base = timeParts(runtime)
  if (base === null) return ''
  const shifted = new Date(base.epoch + offsetMinutes * 60_000)
  return `${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}`
}

/**
 * 用 moment 风格的格式串渲染时间快照。
 *
 * 只支持本模块声明支持的记号（`YYYY`、`MM`、`DD`、`HH`、`mm`、`dddd`），其余原样输出。
 * 酒馆用 moment 全量解析（`time-macros.js:82`），本模块是**近似**，差异登记在模块头
 * 的「已知行为差异」里。
 *
 * @param {{year: number, month: number, day: number, hour: number, minute: number, weekday: number}} parts - 时间分量。
 * @param {string} format - 格式串。
 * @returns {string} 渲染结果。
 */
function formatMomentLike(parts, format) {
  const source = typeof format === 'string' ? format : ''
  if (source.trim() === '') return 'Invalid date'
  // **单遍**替换：链式 `.replace(/g)` 会让后续规则命中前一条规则刚写进去的字面量
  // （例如 `HH:mm` 里的 `mm` 会被当成月份）。用一条交替正则保证每个位置只替换一次。
  return source.replace(/YYYY|MM|DD|HH|mm|dddd/g, (token) => {
    switch (token) {
      case 'YYYY': return String(parts.year)
      case 'MM': return pad2(parts.month)
      case 'DD': return pad2(parts.day)
      case 'HH': return pad2(parts.hour)
      case 'mm': return pad2(parts.minute)
      case 'dddd': return WEEKDAY_NAMES[parts.weekday]
      default: return token
    }
  })
}

/**
 * 求 `{{if}}`。
 *
 * 对齐 `core-macros.js:159-212`：
 * 1. 条件前导 `!` 取反（`:166-169`）；
 * 2. 条件先求值（`delayArgResolution:true`，`:158`）；
 * 3. 条件是 `.var` / `$var` 简写时改走 `getvar` / `getglobalvar`（`:176-182`）；
 * 4. 条件是**裸宏名**且该宏可零参调用时自动求值（`:185-188`）；
 * 5. 真值判定 `condition === '' || isFalseBoolean(condition)`（`:192`），
 *    `isFalseBoolean` 对 `'false'` / `'off'` / `'0'` 为真（`utils.js`）；
 * 6. 只在**命中的分支**里求值嵌套宏（`:200-211`）。
 *
 * @param {MacroCall} call - `{{if}}` 调用。
 * @param {object} runtime - 求值运行时。
 * @returns {string} 命中分支的求值结果。
 */
function evaluateIf(call, runtime) {
  const rawCondition = call.rawArgs.length > 0 ? call.rawArgs[0] : ''
  let inverted = false
  let condition = rawCondition
  if (/^\s*!/.test(rawCondition)) {
    inverted = true
    condition = rawCondition.replace(/^\s*!\s*/, '')
  }
  // 条件里的嵌套宏先求值。
  condition = evaluateText(condition, runtime, call.innerStart + call.rawInner.indexOf(rawCondition))

  // 变量简写判定必须与 `parseInterior` 用**同一条**名字规则（`MacroLexer.js:26`）。
  // 酒馆的判据是 `new RegExp('^([.$])(' + MACRO_VARIABLE_SHORTHAND_PATTERN.source + ')$')`
  // ——名字不能以 `-` 结尾；之前的 `/^([.$])([a-zA-Z][\w-]*)$/` 允许 `-` 结尾，于是
  // `{{if .x-}}` 被当成「读变量 `x-`」（值通常是空串 ⇒ 恒假，命中 else），而酒馆根本
  // 不匹配、条件保持字面量 `.x-`（非空 ⇒ 恒真，命中 then）。
  const shorthandMatch = /^([.$])([a-zA-Z][\w-]*)$/.exec(condition.trim())
  const shorthand = shorthandMatch !== null && VARIABLE_NAME_PATTERN.test(shorthandMatch[2])
    ? shorthandMatch
    : null
  if (shorthand) {
    const scopeName = shorthand[1] === '.' ? 'local' : 'global'
    condition = runtime.variables.get(scopeName, shorthand[2])
  } else if (isImplementedMacro(condition.trim()) && !condition.includes('{{')) {
    // 裸宏名且可零参调用：自动求值（core-macros.js:185-188）。
    condition = evaluateText(`{{${condition.trim()}}}`, runtime, call.start)
  }

  let isFalsy = condition === '' || isFalseBoolean(condition)
  if (inverted) isFalsy = !isFalsy

  const thenNodes = call.__children ?? []
  const elseIndex = call.__elseIndex ?? -1
  // `children` 里第 `elseIndex` 项就是 `{{else}}` 节点本身：then 分支是它**之前**的节点，
  // else 分支是它**之后**的节点（core-macros.js:195-203 的 splitOnTopLevelElse）。
  const chosen = !isFalsy
    ? (elseIndex >= 0 ? thenNodes.slice(0, elseIndex) : thenNodes)
    : (elseIndex >= 0 ? thenNodes.slice(elseIndex + 1) : [])

  /** @type {string[]} */
  const parts = []
  for (const node of chosen) {
    parts.push(node.type === 'text' ? node.raw : evaluateNode(node, runtime))
  }
  const result = parts.join('')
  return call.preserveWhitespace ? result : trimScopedContent(result)
}

/**
 * `isFalseBoolean` 的等价实现（`public/scripts/utils.js`）。
 *
 * @param {string} value - 条件文本。
 * @returns {boolean} 属于「假值」返回 `true`。
 */
function isFalseBoolean(value) {
  return /^(false|off|0)$/i.test(String(value).trim())
}

/**
 * 作用域内容的自动 trim + 去缩进（`MacroEngine.js:372-413`）。
 *
 * @param {string} content - 作用域内容。
 * @returns {string} 处理后的内容。
 */
export function trimScopedContent(content) {
  const source = typeof content === 'string' ? content : ''
  if (source === '') return ''
  const lines = source.split('\n')
  let baseIndent = 0
  for (const line of lines) {
    if (line.trim() !== '') {
      const match = /^[ \t]*/.exec(line)
      baseIndent = match ? match[0].length : 0
      break
    }
  }
  if (baseIndent === 0) return source.trim()
  const dedented = lines.map((line) => {
    const match = /^[ \t]*/.exec(line)
    const indent = match ? match[0].length : 0
    return indent >= baseIndent ? line.slice(baseIndent) : line.trimStart()
  })
  return dedented.join('\n').trim()
}

// --------------------------------------------------------------------------
// 有状态宏：随机 / 骰子 / 变量
// --------------------------------------------------------------------------

/**
 * 把一个列表参数拆成候选（`core-macros.js:410-422` 的 `readSingleArgsRandomList`）。
 *
 * 单参数时：含 `::` 优先按 `::` 切分，否则按逗号切分，其中 `\,` 是**转义逗号**。
 *
 * @param {string[]} args - 宏参数。
 * @returns {string[]} 候选列表。
 */
export function readRandomList(args) {
  if (!Array.isArray(args) || args.length === 0) return []
  if (args.length > 1) {
    // 空片段不是候选：`{{random::{{char}}::{{user}}}}` 里嵌套宏两侧的空段必须丢掉，
    // 否则「空串」会被当成一个合法候选。
    return args.map((item) => item.trim()).filter((item) => item !== '')
  }
  const single = String(args[0])
  if (single.includes('::')) return single.split('::').map((item) => item.trim()).filter((item) => item !== '')
  const PLACEHOLDER = '\u0000COMMA\u0000'
  return single
    .replace(/\\,/g, PLACEHOLDER)
    .split(',')
    .map((item) => item.trim().replaceAll(PLACEHOLDER, ','))
    .filter((item) => item !== '')
}

/**
 * `{{roll}}` 的**骰子数**上限。
 *
 * 上游**没有**这条限制：酒馆 `core-macros.js:333` 把骰式交给 `droll@0.2.1`，
 * 而 `droll.js:62` 只做词法校验、`droll.js:95-97` 直接 `for (a=0; a<numDice; a++)`
 * 掷满 `numDice` 次——`{{roll:999999999999d6}}` 在酒馆里同样跑满。所以本上限是
 * **有意加固**（{@link MACRO_DIAGNOSTIC_CODES}.ROLL_LIMIT_EXCEEDED），不是对齐上游。
 *
 * 实测（Node v24.19.0 / Windows）：每颗骰子约 19 ns，`{{roll:20000000d6}}` 356 ms、
 * `{{roll:100000000d6}}` 1.85 s；骰子数到 2²⁷（134 217 728）时约 2.5 s 并**仍然返回一个数**，
 * 再多一颗 `rolls.push` 就抛 `RangeError: Invalid array length`——那 2.5 s 白花，结果不是数字，
 * 而是原文 `{{roll:…}}` 连同 `HANDLER_FAILED` 一起进提示词。宏引擎是同步的，
 * 一个第三方预设就能让渲染线程停 2.5 s，且预设里可以放很多条。
 *
 * 1000 颗 ≈ 20 µs，比任何真实骰式（`1d20` / `3d6+4` / `1d100`）宽出三个数量级，
 * 又把最坏情况从 2.5 s 压到 20 µs 量级。**不截断成小数字**：超限时按模块既有的
 * 固定空值行为展开成空串 + 诊断，否则作者会以为真的掷了 10¹² 颗。
 *
 * @type {number}
 */
const MAX_ROLL_DICE = 1000

/**
 * `{{roll}}` 的**面数**上限。
 *
 * 面数没有时间成本（`Math.floor(next() * sides) + 1` 是 O(1)），但超过这里就没有意义了：
 * `{{roll:1d99999999999999999999}}` 会展开成 20 位的 `"19851004962674690000"`，
 * 而 400 位数字经 `Number()` 溢出成 `Infinity`，`{{roll:1d99…9}}` **安静地**展开成
 * `"Infinity"`（实测：无任何诊断，`RESOLVED`）——一个宏在提示词里写出 `Infinity`
 * 比报错更坏。1e6 面（`d1000000`）已远超真实用法。
 *
 * @type {number}
 */
const MAX_ROLL_SIDES = 1000000

/**
 * 掷骰：支持 `NdM±K` 与纯数字（纯数字按 `1dX` 处理，`core-macros.js:323-325`）。
 *
 * 超过 {@link MAX_ROLL_DICE} / {@link MAX_ROLL_SIDES} 时**不掷**，返回 `exceeded`
 * 让调用方给出可归因的诊断。
 *
 * @param {string} formula - 骰式。
 * @param {() => number} next - 随机源。
 * @returns {{ok: boolean, total: number, rolls: number[], exceeded?: {field: 'dice'|'sides', literal: string, limit: number}}} 结果。
 */
function rollDice(formula, next) {
  const trimmed = String(formula ?? '').trim()
  if (/^\d+$/.test(trimmed)) return rollDice(`1d${trimmed}`, next)
  const match = /^(\d+)d(\d+)(?:([+-])(\d+))?$/i.exec(trimmed)
  if (!match) return { ok: false, total: 0, rolls: [] }
  const count = Number(match[1])
  const sides = Number(match[2])
  if (count <= 0 || sides <= 0) return { ok: false, total: 0, rolls: [] }
  // 闸门必须在 `Number()` **之后**、循环**之前**，并且写成 `!(x <= MAX)` 而不是 `x > MAX`：
  // 400 位数字的骰子数会被 `Number()` 变成 `Infinity`，`count <= 0` 放行、`Infinity > MAX` 也
  // 能判，但 `NaN` 只有前一种写法兜得住。少了这道闸门，上界就是 `Infinity`。
  if (!(count <= MAX_ROLL_DICE)) {
    return { ok: false, total: 0, rolls: [], exceeded: { field: 'dice', literal: match[1], limit: MAX_ROLL_DICE } }
  }
  if (!(sides <= MAX_ROLL_SIDES)) {
    return { ok: false, total: 0, rolls: [], exceeded: { field: 'sides', literal: match[2], limit: MAX_ROLL_SIDES } }
  }
  /** @type {number[]} */
  const rolls = []
  for (let index = 0; index < count; index += 1) {
    rolls.push(Math.floor(next() * sides) + 1)
  }
  const modifier = match[3] ? (match[3] === '-' ? -1 : 1) * Number(match[4]) : 0
  return { ok: true, total: rolls.reduce((sum, item) => sum + item, 0) + modifier, rolls }
}

/**
 * 求一个**有状态**宏。
 *
 * @param {MacroCall} call - 宏调用。
 * @param {object} runtime - 求值运行时。
 * @returns {{handled: boolean, value: string}} `handled=false` 表示不是有状态宏。
 */
function evaluateStateful(call, runtime) {
  const name = MACRO_ALIASES[call.name.toLowerCase()] ?? call.name.toLowerCase()
  const scope = runtime.variables
  const isGlobal = name.includes('global')
  const bucket = isGlobal ? 'global' : 'local'
  const first = call.args.length > 0 ? call.args[0].trim() : ''
  const second = call.args.length > 1 ? call.args[1] : ''

  const noteWrite = (op, committed) => {
    runtime.diagnostics.push({
      code: committed
        ? MACRO_DIAGNOSTIC_CODES.STATEFUL_WRITE_COMMITTED
        : MACRO_DIAGNOSTIC_CODES.PREVIEW_WRITE_NOT_COMMITTED,
      macro: call.name,
      position: call.start,
      detail: committed
        ? `{{${call.name}}} 在 apply 模式下已把 ${bucket} 变量 "${first}" 写回正式存储`
        : `{{${call.name}}} 在 preview 模式下只写入 overlay，正式变量未被改动（${op}）`,
    })
  }

  /** @param {string} varName @returns {boolean} 变量名是否合法 */
  const requireName = (varName) => {
    if (VARIABLE_NAME_PATTERN.test(varName)) return true
    runtime.diagnostics.push({
      code: MACRO_DIAGNOSTIC_CODES.VARIABLE_NAME_INVALID,
      macro: call.name,
      position: call.start,
      detail: `变量名 "${varName}" 不合法：必须以字母开头、以词字符结尾（MacroLexer.js:26）`,
    })
    return false
  }

  switch (name) {
    case 'roll': {
      const result = rollDice(first, runtime.random.next)
      if (!result.ok) {
        const over = result.exceeded
        // 两条诊断必须分开：骰式本身**合法**（上游 droll 收它、只是会跑很久），
        // 用 ROLL_FORMULA_INVALID 报它等于谎报语法错误，作者会去查一个不存在的语法问题。
        runtime.diagnostics.push(over
          ? {
            code: MACRO_DIAGNOSTIC_CODES.ROLL_LIMIT_EXCEEDED,
            macro: 'roll',
            position: call.start,
            detail: `骰式 "${excerpt(first)}" 的${over.field === 'dice' ? '骰子数' : '面数'} ${excerpt(over.literal, 24)} 超过上限 ${over.limit}，未掷骰、按固定空值行为展开为空串（酒馆侧 droll 无此上限，本模块为防同步卡死有意加固）`,
          }
          : {
            code: MACRO_DIAGNOSTIC_CODES.ROLL_FORMULA_INVALID,
            macro: 'roll',
            position: call.start,
            detail: `骰式 "${first}" 非法，按固定空值行为展开为空串`,
          })
        return { handled: true, value: '' }
      }
      return { handled: true, value: String(result.total) }
    }
    case 'random':
    case 'pick': {
      const list = readRandomList(call.args)
      if (list.length === 0) {
        runtime.diagnostics.push({
          code: MACRO_DIAGNOSTIC_CODES.RANDOM_LIST_EMPTY,
          macro: call.name,
          position: call.start,
          detail: '随机宏没有候选列表，按固定空值行为展开为空串',
        })
        return { handled: true, value: '' }
      }
      const drawIndex = runtime.randomDraws.length
      let seed
      if (name === 'pick') {
        // 酒馆用「聊天哈希 + 内容哈希 + 位置 + reroll 种子」派生稳定种子
        // （core-macros.js:401-403）。本模块用环境里的同名字段，缺省为空串。
        const chatIdHash = normalizeValue(runtime.environment?.chatIdHash)
        const rerollSeed = normalizeValue(runtime.environment?.pickRerollSeed)
        seed = seedFromText([chatIdHash, runtime.random.seed, call.start, rerollSeed].join('-'))
      } else {
        // `{{random}}` 的种子 = 任务种子 + 抽取序号 + 位置 + 候选内容。
        // 它**不读** `runtime.random.next`：`next` 只有 `{{roll}}` 用。因此未注入任务种子时，
        // 同一段文本每次求值仍然得到同一个候选（诊断里必须这么写，见下）。
        seed = seedFromText([runtime.random.seed, drawIndex, call.start, list.join('\u0001')].join('\u0000'))
      }
      const picked = list[Math.floor(mulberry32(seed)() * list.length)]
      runtime.randomDraws.push({
        macro: name,
        index: drawIndex + 1,
        value: picked,
        seed,
        position: call.start,
      })
      runtime.diagnostics.push({
        code: MACRO_DIAGNOSTIC_CODES.RANDOM_DRAW,
        macro: name,
        position: call.start,
        // 无任务种子时 `runtime.random.reproducible === false`，但那只说明**注入的随机源**
        // 不可复现——`{{random}}` / `{{pick}}` 根本不用它，种子来自「位置 + 候选内容」，
        // 结果完全确定。旧文案写「随机源不可复现」，等于让作者去查一个不存在的问题。
        detail: `${name} 第 ${drawIndex + 1} 次抽取 → "${picked}"（种子 ${seed}${runtime.random.reproducible
          ? ''
          : '；本次未注入任务种子，但本宏不读随机源 next()，种子由「位置 + 候选内容」派生，因此同一段文本重复求值结果相同'}）`,
      })
      return { handled: true, value: picked }
    }
    case 'setvar':
    case 'setglobalvar': {
      if (!requireName(first)) return { handled: true, value: '' }
      scope.set(bucket, first, second)
      noteWrite('set', scope.mode === 'apply')
      return { handled: true, value: '' }
    }
    case 'addvar':
    case 'addglobalvar': {
      if (!requireName(first)) return { handled: true, value: '' }
      scope.add(bucket, first, second)
      noteWrite('add', scope.mode === 'apply')
      return { handled: true, value: '' }
    }
    case 'incvar':
    case 'incglobalvar': {
      if (!requireName(first)) return { handled: true, value: '' }
      const value = scope.inc(bucket, first)
      noteWrite('inc', scope.mode === 'apply')
      return { handled: true, value }
    }
    case 'decvar':
    case 'decglobalvar': {
      if (!requireName(first)) return { handled: true, value: '' }
      const value = scope.dec(bucket, first)
      noteWrite('dec', scope.mode === 'apply')
      return { handled: true, value }
    }
    case 'getvar':
    case 'getglobalvar': {
      if (!requireName(first)) return { handled: true, value: '' }
      return { handled: true, value: scope.get(bucket, first) }
    }
    case 'hasvar':
    case 'varexists':
    case 'hasglobalvar':
    case 'globalvarexists': {
      if (!requireName(first)) return { handled: true, value: 'false' }
      return { handled: true, value: scope.has(bucket, first) ? 'true' : 'false' }
    }
    case 'deletevar':
    case 'flushvar':
    case 'deleteglobalvar':
    case 'flushglobalvar': {
      if (!requireName(first)) return { handled: true, value: '' }
      scope.delete(bucket, first)
      noteWrite('delete', scope.mode === 'apply')
      return { handled: true, value: '' }
    }
    case 'lastgenerationtype': {
      return { handled: true, value: normalizeValue(runtime.environment?.lastGenerationType) }
    }
    default:
      return { handled: false, value: '' }
  }
}

/**
 * 求一个**变量简写表达式**（`{{.x}}`、`{{$x}}`、`{{.x++}}`、`{{.x ??= v}}` 等）。
 *
 * 语义对齐 `MacroCstWalker.js:512-783`：
 * - `++` / `--` 自增自减并返回新值；
 * - `??=` / `||=` 仅在未定义 / 假值时赋值，返回赋值后的值；
 * - `??` / `||` 返回变量值或兜底值；
 * - `-=` / `+=` 算术并返回新值；
 * - `==` / `!=` / `>=` / `>` / `<=` / `<` 返回 `'true'` / `'false'`；
 * - `=` 赋值并返回新值；
 * - 无运算符时就是读取。
 *
 * @param {MacroCall} call - 变量简写调用。
 * @param {object} runtime - 求值运行时。
 * @returns {string} 求值结果。
 */
function evaluateVariableExpression(call, runtime) {
  const expression = call.variableExpr
  const scope = expression.isGlobal ? 'global' : 'local'
  const variables = runtime.variables
  const name = expression.name
  // 只有当操作数本身含嵌套宏时才求值（MacroCstWalker.js:794-855 的 `#evaluateVariableValue`）。
  const operand = expression.operandIsMacro
    ? evaluateText(expression.operand, runtime, call.innerStart)
    : expression.operand

  /**
   * 记一条变量简写的「已使用」。
   * @param {string} value - 求值结果。
   * @returns {string} 原样返回 `value`。
   */
  const record = (value) => {
    runtime.used.push({ macro: `${expression.isGlobal ? '$' : '.'}${name}`, value: normalizeValue(value), position: call.start })
    return value
  }

  if (!VARIABLE_NAME_PATTERN.test(name)) {
    runtime.diagnostics.push({
      code: MACRO_DIAGNOSTIC_CODES.VARIABLE_NAME_INVALID,
      macro: name,
      position: call.start,
      detail: `变量简写 "${name}" 的名字不合法（MacroLexer.js:26）`,
    })
    return ''
  }

  /** @type {boolean} */
  let committed = false
  const markWrite = () => {
    committed = variables.mode === 'apply'
    runtime.diagnostics.push({
      code: committed
        ? MACRO_DIAGNOSTIC_CODES.STATEFUL_WRITE_COMMITTED
        : MACRO_DIAGNOSTIC_CODES.PREVIEW_WRITE_NOT_COMMITTED,
      macro: name,
      position: call.start,
      detail: committed
        ? `变量简写 {{${expression.isGlobal ? '$' : '.'}${name}}} 已写回正式存储`
        : `变量简写 {{${expression.isGlobal ? '$' : '.'}${name}}} 只写入 overlay，正式变量未被改动`,
    })
  }

  switch (expression.operator) {
    case null:
      return record(variables.get(scope, name))
    case '++': {
      const value = variables.inc(scope, name)
      markWrite()
      return record(value)
    }
    case '--': {
      const value = variables.dec(scope, name)
      markWrite()
      return record(value)
    }
    case '=': {
      const value = variables.set(scope, name, operand)
      markWrite()
      return record(value)
    }
    case '+=': {
      const value = variables.add(scope, name, operand)
      markWrite()
      return record(value)
    }
    case '-=': {
      const value = String(Number(variables.get(scope, name) || 0) - Number(operand))
      variables.set(scope, name, value)
      markWrite()
      return record(value)
    }
    case '??=': {
      if (!variables.has(scope, name)) {
        const value = variables.set(scope, name, operand)
        markWrite()
        return record(value)
      }
      return record(variables.get(scope, name))
    }
    case '||=': {
      if (!variables.get(scope, name)) {
        const value = variables.set(scope, name, operand)
        markWrite()
        return record(value)
      }
      return record(variables.get(scope, name))
    }
    case '??': {
      return record(variables.has(scope, name) ? variables.get(scope, name) : operand)
    }
    case '||': {
      return record(variables.get(scope, name) || operand)
    }
    case '==': return record(variables.get(scope, name) === operand ? 'true' : 'false')
    case '!=': return record(variables.get(scope, name) !== operand ? 'true' : 'false')
    default: {
      const left = Number(variables.get(scope, name))
      const right = Number(operand)
      if (!Number.isFinite(left) || !Number.isFinite(right)) {
        runtime.diagnostics.push({
          code: MACRO_DIAGNOSTIC_CODES.VARIABLE_NAME_INVALID,
          macro: name,
          position: call.start,
          detail: `变量简写比较运算符 ${expression.operator} 的输入不是数值，按 MacroCstWalker.js:660-783 记警告并返回 'false'`,
        })
        return record('false')
      }
      switch (expression.operator) {
        case '>=': return record(left >= right ? 'true' : 'false')
        case '>': return record(left > right ? 'true' : 'false')
        case '<=': return record(left <= right ? 'true' : 'false')
        case '<': return record(left < right ? 'true' : 'false')
        default: return record('false')
      }
    }
  }
}

// --------------------------------------------------------------------------
// CST 求值器
// --------------------------------------------------------------------------

/**
 * 求一个 CST 节点。
 *
 * @param {object} node - CST 节点。
 * @param {object} runtime - 求值运行时。
 * @returns {string} 求值结果。
 */
function evaluateNode(node, runtime) {
  if (node.type === 'text') return node.raw
  // 超深嵌套的节点：解析期已记 {@link MACRO_DIAGNOSTIC_CODES}.NESTING_TOO_DEEP，
  // 这里**不求值**、整段原文返回——继续下潜就是栈溢出。
  if (node.depthLimited === true) return node.spanText
  const call = node.call

  const lower = call.name.toLowerCase()
  const canonical = MACRO_ALIASES[lower] ?? lower
  // 只有「本身就在作用域形态里」的宏缺闭合标签才值得报：`{{trim}}` 是合法的非作用域
  // 用法（core-macros.js:88-93），不该被当成未闭合的作用域。
  const hasScope = Array.isArray(node.children) && node.children.length > 0
  if (node.unclosed && hasScope && SCOPED_CAPABLE_MACROS.has(canonical)) {
    runtime.diagnostics.push({
      code: MACRO_DIAGNOSTIC_CODES.UNCLOSED_SCOPE,
      macro: call.name,
      position: call.start,
      detail: `{{${call.name}}} 缺少 {{/${call.name}}} 闭合标签，其后内容按普通文本继续求值`,
    })
  }

  // 变量简写。
  if (call.kind === 'variable') return evaluateVariableExpression(call, runtime)

  // 不接受作用域内容的宏：开启标签、内容与闭合标签**一并原文保留**
  // （MacroCstWalker.js:1181-1189 的 keepRaw）。
  if (hasScope && !SCOPED_CAPABLE_MACROS.has(canonical)) {
    runtime.diagnostics.push({
      code: MACRO_DIAGNOSTIC_CODES.SCOPE_NOT_ACCEPTED,
      macro: call.name,
      position: call.start,
      detail: `宏 "${call.name}" 不接受作用域内容，{{${call.name}}}…{{/${call.name}}} 已整段原文保留`,
    })
    return node.spanText
  }

  const group = macroGroupOf(call.name)

  if (lower === 'if') {
    // `{{if}}` 的 `delayArgResolution:true`（core-macros.js:158）意味着**不能**先求值整个
    // 作用域内容：只求值命中的那个分支（core-macros.js:200-211）。因此这里在计算
    // `scopedValue` 之前就返回。
    call.__children = node.children ?? []
    call.__elseIndex = node.elseIndex ?? -1
    const value = evaluateIf(call, runtime)
    delete call.__children
    delete call.__elseIndex
    recordUsed(runtime, call.name, value, call.start)
    return value
  }

  // 作用域内容：作为**最后一个无名参数**（MacroCstWalker.js:424-455）。
  const scopedValue = hasScope ? evaluateNodes(node.children, runtime) : ''

  if (lower === 'trim' && hasScope) {
    // 作用域形态：返回内容本身（引擎已自动 trim，core-macros.js:88-90）。
    const value = call.preserveWhitespace ? scopedValue : trimScopedContent(scopedValue)
    recordUsed(runtime, 'trim', value, call.start)
    return value
  }

  if (lower === 'else' && hasScope) {
    // 作用域外使用：返回哨兵，后处理器清除（core-macros.js:224、MacroEngine.js:320）。
    runtime.diagnostics.push({
      code: MACRO_DIAGNOSTIC_CODES.ELSE_OUTSIDE_IF,
      macro: 'else',
      position: call.start,
      detail: '{{else}} 出现在 {{if}} 作用域之外，哨兵会被后处理器清除',
    })
    return ELSE_MARKER + scopedValue
  }

  if (group === MACRO_GROUP.SCRIPT) {
    return notImplemented(call, runtime)
  }

  if (group === MACRO_GROUP.STATEFUL) {
    // 有状态宏的作用域内容：按酒馆行为把内容作为最后一个参数（如 setvar 的取值）。
    if (scopedValue !== '' && call.args.length === 1) call.args.push(scopedValue)
    // 参数里的嵌套宏**先求值**（MacroCstWalker.js:413、`:396-436`）——
    // `{{random::{{char}}::{{user}}}}` 的候选必须是展开后的名字，不是宏文本。
    const result = runHandler(
      () => evaluateStateful({ ...call, args: evaluateArguments(call, runtime) }, runtime),
      call,
      runtime,
    )
    if (result.failed) return call.raw
    if (result.handled) {
      recordUsed(runtime, call.name, result.value, call.start)
      return result.value
    }
    return notImplemented(call, runtime)
  }

  if (group === MACRO_GROUP.DETERMINISTIC) {
    const result = runHandler(
      () => evaluateDeterministic({ ...call, args: evaluateArguments(call, runtime) }, runtime),
      call,
      runtime,
    )
    if (result.failed) return call.raw
    if (result.handled) {
      recordUsed(runtime, call.name, result.value, call.start)
      return result.value
    }
    return notImplemented(call, runtime)
  }

  // 未登记分组：按脚本宏处理（保守：不执行）。
  runtime.diagnostics.push({
    code: MACRO_DIAGNOSTIC_CODES.GROUP_UNKNOWN,
    macro: call.name,
    position: call.start,
    detail: `宏 "${call.name}" 不在分组表里，按脚本宏处理（不执行、原文保留）`,
  })
  return notImplemented(call, runtime)
}

/**
 * 求一个宏的全部无名参数：**内层优先**（MacroCstWalker.js:356、`:396-436`）。
 *
 * 参数原文里含嵌套宏时先求值，结果才是外层宏看到的取值。纯文本参数原样返回
 * （`evaluateText` 对没有宏的文本是恒等映射），因此可以无差别地对每个参数调用。
 *
 * @param {MacroCall} call - 宏调用。
 * @param {object} runtime - 求值运行时。
 * @returns {string[]} 求值后的参数列表。
 */
function evaluateArguments(call, runtime) {
  const evaluated = call.rawArgs.map((raw, index) => (
    typeof raw === 'string' && raw.includes('{{')
      ? evaluateText(raw, runtime, call.innerStart)
      : (call.args[index] ?? '')
  ))
  // 作用域内容不在 `rawArgs` 里（它是求值后追加的最后一个无名参数，
  // MacroCstWalker.js:424-455），必须原样保留在末尾。
  for (let index = call.rawArgs.length; index < call.args.length; index += 1) {
    evaluated.push(call.args[index])
  }
  return evaluated
}

/**
 * 求一串节点。
 *
 * @param {object[]} nodes - CST 节点列表。
 * @param {object} runtime - 求值运行时。
 * @returns {string} 拼接后的文本。
 */
function evaluateNodes(nodes, runtime) {
  /** @type {string[]} */
  const parts = []
  for (const node of nodes) parts.push(evaluateNode(node, runtime))
  return parts.join('')
}

/**
 * 执行一次宏求值，并**捕获 handler 抛出的异常**。
 *
 * 对齐 `MacroEngine.js:220-237`：酒馆把 `MacroRegistry.executeMacro` 包在 try/catch 里，
 * 任何异常都记一条告警并**原样返回宏文本**——异常绝不穿出引擎。模块头的对照表也把这一条
 * 写成了「handler 抛错原样保留 → diagnostics + 原文」，但原先没有任何一层 try/catch，
 * 于是 `{{space::-1}}`（`String.prototype.repeat` 抛 `RangeError: Invalid count value`）、
 * `{{space::999999999}}`（`RangeError: Invalid string length`）以及
 * `{{newline::-1}}` 之类的输入会把异常**直接抛给调用方**，与模块自述的「不抛错」矛盾。
 *
 * @param {() => {handled: boolean, value: string}} handler - 求值函数。
 * @param {MacroCall} call - 宏调用（异常时返回它的原文）。
 * @param {object} runtime - 求值运行时。
 * @returns {{handled: boolean, value: string, failed: boolean}} 求值结果；
 *   `failed` 为 `true` 表示抛错已兜底，调用方应返回 `call.raw`。
 */
function runHandler(handler, call, runtime) {
  try {
    return { ...handler(), failed: false }
  } catch (error) {
    runtime.diagnostics.push({
      code: MACRO_DIAGNOSTIC_CODES.HANDLER_FAILED,
      macro: call.name,
      position: call.start,
      detail: `宏 "${call.name}" 求值抛错（${error instanceof Error ? error.message : String(error)}），按酒馆语义原样保留（MacroEngine.js:229-237）`,
    })
    return { handled: false, value: '', failed: true }
  }
}

/**
 * 处理「未实现」：**原文保留 + 诊断**；必需时进入 `blocked`。
 *
 * @param {MacroCall} call - 宏调用。
 * @param {object} runtime - 求值运行时。
 * @returns {string} 原文（`{{name...}}`）。
 */
function notImplemented(call, runtime) {
  const required = runtime.requiredNames.has(call.name.toLowerCase())
  const detail = required
    ? `宏 "${call.name}" 是必需但未实现的脚本/扩展宏：已原文保留，调用方必须据此阻塞正式写作，不得把宏文本当提示词发出`
    : `宏 "${call.name}" 未实现（脚本 / 扩展 / 外部动作宏），已原文保留、未执行`
  runtime.diagnostics.push({
    code: required
      ? MACRO_DIAGNOSTIC_CODES.REQUIRED_MACRO_BLOCKED
      : MACRO_DIAGNOSTIC_CODES.SCRIPT_MACRO_NOT_IMPLEMENTED,
    macro: call.name,
    position: call.start,
    detail,
  })
  if (required) {
    if (!runtime.blocked.includes(call.name)) runtime.blocked.push(call.name)
  } else if (!runtime.missing.includes(call.name)) {
    runtime.missing.push(call.name)
  }
  return call.raw
}

/**
 * 记一条「已使用」。
 *
 * @param {object} runtime - 求值运行时。
 * @param {string} name - 宏名（原样大小写）。
 * @param {string} value - 展开后的取值。
 * @param {number} position - 宏在原文中的起始下标。
 * @returns {void}
 */
function recordUsed(runtime, name, value, position) {
  runtime.used.push({ macro: name, value: normalizeValue(value), position })
  runtime.diagnostics.push({
    code: value === '' ? MACRO_DIAGNOSTIC_CODES.EMPTY_VALUE : MACRO_DIAGNOSTIC_CODES.RESOLVED,
    macro: name,
    position,
    detail: value === ''
      ? `宏 "${name}" 已按固定空值行为展开为空串`
      : `宏 "${name}" 展开为 "${excerpt(value)}"`,
  })
}

/**
 * 求一段**独立文本**（嵌套宏、`if` 分支、变量值）。
 *
 * 会临时把 `runtime.currentPosition` 移到 `contextOffset`，使嵌套宏的诊断位置回到原文坐标
 * （与 `MacroCstWalker.js:1117-1118` 的 `contextOffset` 同义）。
 *
 * @param {string} text - 待求值文本。
 * @param {object} runtime - 求值运行时。
 * @param {number} contextOffset - 该文本在原文中的起始下标。
 * @returns {string} 求值结果。
 */
function evaluateText(text, runtime, contextOffset) {
  // 参数里的嵌套宏是**重新解析**的（`evaluateArguments` → 本函数 → `parse`），
  // 每层只让 CST 深 1，因此 `parse` 里的深度闸门看不见这条递归
  // （`{{random::{{random::…}}}}`）。这里按「重新进入求值的次数」再设一道闸门。
  const depth = (runtime.nestingDepth ?? 0) + 1
  if (depth > MAX_MACRO_NESTING_DEPTH) {
    runtime.diagnostics.push({
      code: MACRO_DIAGNOSTIC_CODES.NESTING_TOO_DEEP,
      macro: '',
      position: contextOffset,
      detail: `嵌套宏的求值深度超过 ${MAX_MACRO_NESTING_DEPTH} 层，已原文保留`,
    })
    return text
  }
  const previous = runtime.currentPosition
  runtime.currentPosition = contextOffset
  runtime.nestingDepth = depth
  try {
    const { nodes, diagnostics } = parse(text)
    for (const item of diagnostics) {
      runtime.diagnostics.push({ ...item, position: item.position + contextOffset })
    }
    for (const node of nodes) shiftNode(node, contextOffset)
    return evaluateNodes(nodes, runtime)
  } finally {
    // `finally`：求值中途抛错时也把位置与深度还原，避免污染后续诊断与闸门。
    runtime.currentPosition = previous
    runtime.nestingDepth = depth - 1
  }
}

/**
 * 把 CST 节点里的位置整体平移（嵌套求值时用）。
 *
 * @param {object} node - CST 节点。
 * @param {number} delta - 偏移量。
 * @returns {void}
 */
function shiftNode(node, delta) {
  if (node.type === 'text') {
    node.start += delta
    node.end += delta
    return
  }
  node.call.start += delta
  node.call.end += delta
  node.call.innerStart += delta
  node.call.innerEnd += delta
  if (node.close) {
    node.close.start += delta
    node.close.end += delta
  }
  if (node.contentStart !== null && node.contentStart !== undefined) node.contentStart += delta
  if (node.contentEnd !== null && node.contentEnd !== undefined) node.contentEnd += delta
  for (const child of node.children ?? []) shiftNode(child, delta)
}

// --------------------------------------------------------------------------
// 主入口
// --------------------------------------------------------------------------

/**
 * 宏展开结果。
 *
 * @typedef {object} MacroExpansionResult
 * @property {string} text - 展开后的文本（**已过后处理器**）。
 * @property {Array<{macro: string, value: string, position: number}>} used - 本次实际展开的宏名与取值（按出现顺序）。
 * @property {string[]} missing - 环境里没有取值的宏名（去重、保序）。**不抛错**。
 * @property {string[]} blocked - 必需但未实现的宏名（去重、保序）；**非空时调用方必须阻塞**。
 * @property {Array<{code: string, macro: string, position: number, detail: string}>} diagnostics - 逐条诊断（宏名 + 位置 + 原因，中文）。
 * @property {string[]} warnings - 稳定告警码（例如 {@link MACRO_DIAGNOSTIC_CODES}.VARIABLE_SCOPE_DEFAULTED）。
 * @property {Array<{macro: string, index: number, value: string, seed: number, position: number}>} randomDraws - 随机宏抽取记录（进入任务记录）。
 * @property {Array<{op: string, scope: string, name: string, value: string, before: string, committed: boolean}>} variableJournal - 变量写入日志（preview 模式下 `committed=false`）。
 * @property {object} variableSnapshot - 变量作用域快照（含 `mode`）。
 */

/**
 * 展开文本里的宏。
 *
 * 求值顺序（与酒馆 1.18.0 一致，逐条见模块头表格）：
 * 预处理器 → 词法 + 语法解析 → 作用域配对 → CST 求值（嵌套内层优先，
 * `{{if}}` 只求值命中分支）→ 后处理器。
 *
 * **副作用**：
 * - 默认（`variables` 为 `preview`）**不改变正式变量**——写入只落在
 *   {@link VariableScope} 的 overlay 里，`store` 一个字节都不动；
 * - 只有显式传入 `variables` 且其 `mode === 'apply'` 时才会写回正式存储；
 * - 本函数从不读系统时钟、从不调用 `Math.random`（随机源必须由
 *   `environment.randomSeed` 或 `options.random` 注入）。
 *
 * @param {string} text - 原始文本。
 * @param {object} environment - 宏环境（`MacroEnvironment` 或同形对象）。
 * @param {object} [options] - 求值选项。
 * @param {VariableScope} [options.variables] - 变量作用域；缺省时新建一个 `preview` 作用域。
 * @param {number|string|null} [options.random] - 随机种子；缺省用 `environment.randomSeed`。
 * @param {{next: () => number, seed: number|null, reproducible: boolean}} [options.randomSource] - 直接注入随机源（优先于 `options.random`）。
 * @param {string|Date} [options.now] - 时间快照（优先于 `environment.time.iso`）。
 * @param {string[]} [options.requiredMacros] - 额外声明的**必需**宏名；与 `environment.requiredMacros` 取并集。
 * @returns {MacroExpansionResult} 展开结果。
 */
export function expand(text, environment = {}, options = {}) {
  const source = typeof text === 'string' ? text : ''
  const env = isPlainObject(environment) ? environment : {}
  const opts = isPlainObject(options) ? options : {}

  /** @type {VariableScope} */
  let variables = opts.variables instanceof VariableScope ? opts.variables : null
  /** @type {Array<{code: string, macro: string, position: number, detail: string}>} */
  const diagnostics = []
  /** @type {string[]} */
  const warnings = []
  if (variables === null) {
    // 缺省作用域从环境快照初始化：`environment.localVariables` 是**本次任务的变量快照**
    // （`preset-compile.js` 的 `buildMacroEnvironment` 字段），因此 `{{getvar}}` 能读到它；
    // 但模式仍是 `preview`，任何写入都不会落回调用方的正式存储。
    variables = createVariableScope({
      mode: 'preview',
      local: { ...normalizeStringMap(env.localVariables) },
      global: { ...normalizeStringMap(env.projectVariables) },
    })
    warnings.push(MACRO_DIAGNOSTIC_CODES.VARIABLE_SCOPE_DEFAULTED)
  }

  /** @type {{next: () => number, seed: number|null, reproducible: boolean}} */
  let random
  if (opts.randomSource && typeof opts.randomSource.next === 'function') {
    random = opts.randomSource
  } else if (opts.random !== undefined && opts.random !== null) {
    random = createRandomSource(opts.random)
  } else {
    random = createRandomSource(env.randomSeed ?? null)
  }

  const requiredNames = new Set([
    ...(Array.isArray(env.requiredMacros) ? env.requiredMacros : []),
    ...(Array.isArray(opts.requiredMacros) ? opts.requiredMacros : []),
  ].map((name) => String(name).toLowerCase()))

  /** @type {object} */
  const runtime = {
    environment: env,
    variables,
    values: resolveMacroValues(env),
    random,
    now: opts.now,
    requiredNames,
    diagnostics,
    used: /** @type {Array<{macro: string, value: string, position: number}>} */ ([]),
    missing: /** @type {string[]} */ ([]),
    blocked: /** @type {string[]} */ ([]),
    randomDraws: /** @type {Array<{macro: string, index: number, value: string, seed: number, position: number}>} */ ([]),
    currentPosition: 0,
    nestingDepth: 0,
    originalConsumed: false,
  }

  // 预处理器（priority 10 → 20）。
  const preProcessed = runPreProcessors(source)
  // 词法 + 语法解析（失败回落原文，MacroEngine.js:136-139）。
  const { nodes, diagnostics: parseDiagnostics } = parse(preProcessed)
  for (const item of parseDiagnostics) runtime.diagnostics.push(item)

  const evaluated = evaluateNodes(nodes, runtime)
  const finalText = runPostProcessors(evaluated)

  return {
    text: finalText,
    used: runtime.used,
    missing: runtime.missing,
    blocked: runtime.blocked,
    diagnostics: runtime.diagnostics,
    warnings,
    randomDraws: runtime.randomDraws,
    variableJournal: variables.journal.map((entry) => ({ ...entry })),
    variableSnapshot: variables.snapshot(),
  }
}

/**
 * 找出文本里**必需但未实现**的宏。
 *
 * 调用方在启动正式写作**之前**用它做闸门：返回非空数组就不该发出提示词
 * （第 6.4 节：「出现必需但未实现宏时，兼容运行应阻塞，而不是悄悄把文字当提示词发出」）。
 *
 * 判定规则：
 * 1. 宏属于 {@link SCRIPT_MACROS}（脚本 / 扩展 / 外部动作）；
 * 2. 或宏**不在**任何分组表里（未知宏保守视为未实现）；
 * 3. 且宏名出现在 `requiredMacros` 里。
 *
 * 预处理阶段与解析阶段都会跑，因此 `{{time_UTC+8}}` 与 `<USER>` 不会造成误报。
 *
 * 覆盖范围包含**宏参数里的嵌套宏**（`{{random::{{summary}}}}`、`{{if {{summary}}}}`）：
 * 它们不是 CST 子节点，要等求值时重新解析，所以这里显式再解析一遍参数原文。
 *
 * **副作用**：无。纯函数。
 *
 * @param {string} text - 原始文本。
 * @param {string[]} [requiredMacros] - 调用方声明的必需宏名清单。
 * @returns {string[]} 必需但未实现的宏名（去重、保序，保留文本里的原始大小写）。
 */
export function requiredMacros(text, requiredMacros = []) {
  const source = typeof text === 'string' ? text : ''
  const required = new Set((Array.isArray(requiredMacros) ? requiredMacros : []).map((name) => String(name).toLowerCase()))
  if (required.size === 0) return []

  const preProcessed = runPreProcessors(source)
  const { nodes } = parse(preProcessed)
  /** @type {string[]} */
  const out = []

  /**
   * 遍历节点收集。
   * @param {object[]} list - 节点列表。
   * @param {number} [depth] - 递归层数，超过 {@link MAX_MACRO_NESTING_DEPTH} 时停止。
   * @returns {void}
   */
  const walk = (list, depth = 0) => {
    if (depth > MAX_MACRO_NESTING_DEPTH) return
    for (const node of list) {
      if (node.type !== 'macro') continue
      const lower = String(node.call.name).toLowerCase()
      if (required.has(lower) && !isImplementedMacro(node.call.name)) {
        if (!out.includes(node.call.name)) out.push(node.call.name)
      }
      // 参数里的嵌套宏**不是** CST 子节点（它们要等求值时由 `evaluateText` 重新解析），
      // 因此必须在这里显式再看一遍，否则 `{{random::{{summary}}}}`、`{{if {{summary}}}}`
      // 会从闸门漏过去——而「未实现的必需宏」恰恰是绝不能当提示词发出去的那一类。
      for (const raw of node.call.rawArgs ?? []) {
        if (typeof raw === 'string' && raw.includes('{{')) walk(parse(raw).nodes, depth + 1)
      }
      walk(node.children ?? [], depth + 1)
    }
  }
  walk(nodes)
  return out
}

/**
 * 把一次展开结果压成**可放进任务记录**的摘要。
 *
 * 第 6.4 节要求随机源与时间进入任务记录，因此这里固定输出 `random`（种子与是否可复现）、
 * `now`（时间快照）与 `variableJournal`（变量写入日志）。
 *
 * @param {MacroExpansionResult} result - {@link expand} 的产物。
 * @param {object} [record] - 任务记录补充字段。
 * @param {number|string|null} [record.randomSeed] - 本次任务的随机种子。
 * @param {string} [record.now] - 本次任务的时间快照（ISO）。
 * @returns {object} 摘要对象。
 */
export function summarizeExpansion(result, record = {}) {
  const value = isPlainObject(result) ? result : {}
  return {
    used: (value.used ?? []).map((item) => item.macro),
    missing: [...(value.missing ?? [])],
    blocked: [...(value.blocked ?? [])],
    diagnosticCodes: [...new Set((value.diagnostics ?? []).map((item) => item.code))],
    random: {
      seed: record.randomSeed ?? null,
      now: record.now ?? null,
      draws: (value.randomDraws ?? []).map((item) => ({ macro: item.macro, index: item.index, value: item.value, seed: item.seed })),
    },
    variableJournal: (value.variableJournal ?? []).map((entry) => ({ ...entry })),
  }
}
