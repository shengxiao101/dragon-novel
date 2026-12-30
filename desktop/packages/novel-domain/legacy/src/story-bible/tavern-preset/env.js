/**
 * 运行时宏取值推导（设定侧与创作侧 CLI 共用的唯一实现）。
 *
 * 酒馆在组装 prompt 时会把 `{{user}}` / `<user>` / `{{char}}` 等运行时宏换成运行时值。
 * 本项目没有该运行时，若不给映射，宏语法就会**原样漏进提示词**——这是实测过的真实缺陷。
 *
 * 本模块按项目语义推导：
 *
 * | 宏 | 取值 |
 * |---|---|
 * | `user` | story-bible `characters/**\/*.md` 里第一张角色卡的名字（H1 标题优先，回退到去掉 `CHAR-` 前缀的 ID）；**一张都没有时用 {@link DEFAULT_USER}（"主角"）占位——永不返回空** |
 * | `char`/`bot` | 第二张角色卡（存在时）；只有一张时取它自己 |
 * | `group` | 其余角色卡，顿号分隔（**群聊时**才是全体成员；单聊不写这个键） |
 * | `charIfNotGroup` | `group` 的隐藏别名，取值与它相同（酒馆 env-macros.js:31）。单聊时不存在 `group`，此时按酒馆语义回落成**角色名**（MacroEngine 的 `getGroupValue`：`!selected_group → currentChar`） |
 * | `lastusermessage` | 调用方给的本轮任务文本 |
 *
 * 排序固定为路径的 casefold 序，因此同一份 story-bible 永远推导出同一组取值。
 *
 * **单聊 / 群聊是显式参数**（`is_group`），不再只靠"角色卡数量"隐式判断：
 * 数量推断只是缺省回退，调用方可以用它把作品语义说清楚。这不改变缺省行为。
 *
 * @module story-bible/tavern-preset/env
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/** 本模块导出的全部名字（对照源实现的 `__all__`）。 */
export const __ALL__ = Object.freeze([
  'DEFAULT_USER', 'GROUP_SEPARATOR', 'characterNames', 'deriveEnv', 'isGroupEnv',
  'resolveNameMacros',
])

/** 一张角色卡都没有时的视角角色占位名。 */
export const DEFAULT_USER = '主角'

/**
 * 群成员列表的分隔符。酒馆用 `, `；本项目沿用既有约定（顿号），
 * 两处（setting 侧 env 与 maker 侧 tavern_context）**必须同值**，否则同一份预设
 * 在两个技能里渲染出不同的 `group` 文本。
 * @type {string}
 */
export const GROUP_SEPARATOR = '、'

const TITLE_RE = /^#\s+(.+?)\s*$/m

/**
 * 递归列出目录下的 `*.md` 文件（相对起点的 POSIX 路径）。
 *
 * 与 `Path.rglob("*.md")` 对齐：不跟随符号链接目录；Windows 上 pathlib 的
 * 通配是大小写不敏感的（`os.path.normcase`），这里同样按小写比较后缀。
 *
 * @param {string} directory - 起点目录（绝对或相对）。
 * @returns {string[]} 相对 POSIX 路径列表。
 */
function listMarkdownFiles(directory) {
  /** @type {string[]} */
  const found = []
  /** @param {string} current @returns {void} */
  const walk = (current) => {
    /** @type {import('node:fs').Dirent[]} */
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (entry.isSymbolicLink()) {
        // 符号链接目录不递归（pathlib 的 rglob 默认不跟随）；指向文件的链接按文件处理。
        let isDir = false
        try {
          isDir = statSync(full).isDirectory()
        } catch {
          isDir = false
        }
        if (isDir) continue
      }
      if (entry.name.toLowerCase().endsWith('.md')) {
        found.push(relative(directory, full).split(sep).join('/'))
      }
    }
  }
  walk(directory)
  return found
}

/**
 * 按确定性顺序读出角色卡名字。
 *
 * 读取失败（`OSError` / `UnicodeError`）的卡片被**静默跳过**（与源实现一致）。
 *
 * @param {string|null|undefined} root - 项目根或 story-bible 目录；`null` 表示不提供。
 * @returns {string[]} 角色名列表（去重、保序）。
 */
export function characterNames(root) {
  if (root === null || root === undefined) return []
  const characters = join(String(root), 'characters')
  let isDir = false
  try {
    isDir = statSync(characters).isDirectory()
  } catch {
    isDir = false
  }
  if (!isDir) return []
  const files = listMarkdownFiles(characters)
    .sort((left, right) => (left.toLowerCase() < right.toLowerCase() ? -1 : left.toLowerCase() > right.toLowerCase() ? 1 : 0))
  /** @type {string[]} */
  const names = []
  for (const file of files) {
    let text
    try {
      text = readFileSync(join(characters, ...file.split('/')), 'utf8')
    } catch {
      continue
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    let body = text
    if (text.startsWith('---')) {
      const end = text.indexOf('\n---', 3)
      if (end !== -1) body = text.slice(end + 4)
    }
    const title = TITLE_RE.exec(body)
    let name = title ? title[1].trim() : ''
    if (!name) {
      const identifier = file.split('/').pop().replace(/\.[^.]+$/, '')
      name = identifier.toUpperCase().startsWith('CHAR-') ? identifier.slice(5) : identifier
    }
    if (name && !names.includes(name)) names.push(name)
  }
  return names
}

/**
 * 作品当前是否按**群聊**建模（缺省推断：至少有第三个角色）。
 *
 * 这只是缺省回退。单聊/群聊是作品语义，不是"卡的数量"——调用方知道得更清楚，
 * 因此 {@link deriveEnv} 允许用 `is_group` 显式覆盖。
 *
 * @param {string|null|undefined} root - 项目根或 story-bible 目录。
 * @returns {boolean} 群聊返回 `true`。
 */
export function isGroupEnv(root) {
  return characterNames(root).length > 2
}

/**
 * 由**角色名列表**推导全部"名字族"运行时宏（两侧唯一实现）。
 *
 * 设定侧（story-bible 角色卡）与创作侧（上下文包实体）都只有"一串名字"这一份输入，
 * 因此映射必须放在这里算一次——此前两侧各写一遍，于是出现过分隔符不一致、
 * 以及一边补了 `charIfNotGroup` 另一边没补的分叉。
 *
 * 参数 `resolved`：按确定性顺序排列的角色名（第一个是视角角色）。
 * `is_group`：`undefined`/`null` = 按名字数量推断（`> 2` 视为群聊，保持既有行为）。
 *
 * @param {string[]} resolved - 角色名列表。
 * @param {{is_group?: boolean|null}} [options] - 源实现的 keyword-only 参数。
 * @returns {Record<string, string>} 宏名 → 取值（插入顺序与源实现一致）。
 */
export function resolveNameMacros(resolved, options = {}) {
  const names = Array.isArray(resolved) ? resolved : []
  const requested = options.is_group ?? null
  const groupMode = requested === null || requested === undefined ? names.length > 2 : Boolean(requested)
  /** @type {Record<string, string>} */
  const env = { user: names.length > 0 ? names[0] : DEFAULT_USER }

  // `char` / `bot`：**只要有一个名字就写**。
  //
  // 只有一个名字时也写它自己，而不是留空——这与酒馆单聊语义一致
  // （MacroEnvBuilder.js:194：无群聊时 `char` 与 `charIfNotGroup` 取同一个当前角色名）。
  // 更要紧的是：`{{char}}` 是酒馆默认主提示词与绝大多数现代预设都在用的宏
  // （openai.js:101 / PromptManager.js:2007）。少了这个键，**只有主角一张卡**的作品里
  // 该宏会原样留在系统提示词中——而"一个主角"在写小说里是常态。
  env.char = names.length > 1 ? names[1] : env.user
  env.bot = env.char

  // 群成员 = 除"视角角色"(user) 与"对方角色"(char) 之外的其余名字。
  // **只有群聊模式才产生成员**：显式 `is_group=false` 时即使名字够多也不写 group。
  let members = groupMode && names.length > 2 ? names.slice(2) : []
  if (groupMode && members.length === 0 && names.length > 1) {
    // 显式声明是群聊但只有两个名字：把 char 也算进成员，避免 group 为空。
    members = names.slice(1)
  }
  if (members.length > 0) {
    const joined = members.join(GROUP_SEPARATOR)
    // 酒馆把 group 与 charIfNotGroup 注册在同一个 handler 上，groupNotMuted 在
    // "没有任何成员被静音"时与 group 同值。本项目不建模 muted，因此三个键同源。
    env.group = joined
    env.groupNotMuted = joined
    env.charIfNotGroup = joined
  } else {
    // 单聊：酒馆的 getGroupValue 返回**角色名**（MacroEnvBuilder.js:194）。
    // 空值不写进 env——写了会得到"求值成功但输出空白"，比留原文更难发现。
    // DIVERGENCE: no-independent-persona-name — 本项目没有与角色分开的 Persona 名字段，
    // 单聊的视角角色就是第一个名字。
    env.charIfNotGroup = env.char || env.user
  }

  // `notChar` = "除当前发言角色之外的人"。准确取值需要"谁在发言"这一事实，
  // 本项目**没有建模**（角色卡里没有"当前发言者"字段），因此按可推导的近似取值：
  // 视角角色之外的人 = `user` + 群成员。
  // DIVERGENCE: notchar-speaker-not-modelled — 酒馆按 name1 侧 Persona 推导 notChar
  // 降级语义已在 presets/README.md 与 divergences.js 登记；
  // 需要精确值的调用方用 `preset_env` 显式覆盖。
  env.notChar = members.length > 0 ? [env.user, ...members].join(GROUP_SEPARATOR) : env.user
  return env
}

/**
 * Python `str()` 的等价物（本模块的 `task_text` 归一化用到）。
 *
 * 只处理有差异的两类：`None` → `"None"`、布尔 → `"True"`/`"False"`；
 * 其余走 JS 的 `String()`。容器类型的 repr 不做等价（本项目不会把容器传进这里）。
 *
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形态。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

/**
 * Python 真值判定（用于 `task_text or ""` 这一处）。
 *
 * @param {unknown} value - 任意值。
 * @returns {boolean} 真值判定结果。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (value === true) return true
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * 推导运行时宏取值；`user` 永远有值。
 *
 * `is_group`：`undefined`/`null` 表示按角色卡数量推断（保持既有缺省行为）；显式给
 * `true` / `false` 则以调用方为准。群聊与单聊的区别体现在 `group` 与 `charIfNotGroup`：
 *
 * - 群聊：`group` = 全体成员（顿号分隔），`charIfNotGroup` 与它同值；
 * - 单聊：**不写** `group`，`charIfNotGroup` = 角色名（酒馆单聊就是返回角色名）。
 *
 * `char` / `bot` / `charIfNotGroup` / `notChar` 在任何情况下都会写入，
 * 因此这些宏不会被当成未知宏留在正文里、也不会进 `unresolved_macros`。
 *
 * `names` 可显式传入已读好的角色名（避免同一批文件被读两遍）。
 *
 * @param {string|null|undefined} root - 项目根或 story-bible 目录。
 * @param {{task_text?: unknown, is_group?: boolean|null, names?: string[]|null}} [options]
 *   源实现的 keyword-only 参数。
 * @returns {Record<string, string>} 宏名 → 取值。
 */
export function deriveEnv(root, options = {}) {
  const { task_text = '', is_group = null, names = null } = options ?? {}
  const resolved = names !== null && names !== undefined ? [...names] : characterNames(root)
  const env = resolveNameMacros(resolved, { is_group })
  let text
  if (typeof task_text === 'string') {
    text = task_text
  } else if (Array.isArray(task_text)) {
    text = task_text.map((item) => pyStr(item)).join('\n')
  } else {
    text = pyStr(pyTruthy(task_text) ? task_text : '')
  }
  if (text.trim()) env.lastusermessage = text.trim()
  return env
}