/**
 * 正文装饰器（`@@activate` / `@@dont_activate`）的**共享解析**。
 *
 * ## 为什么把它单独拆出来（审计 B-02）
 *
 * 装饰器此前只被**激活器**解析（`worldbook-activate.js` 的 `parseDecorators`，逐行复刻
 * `world-info.js:4540-4586`）。导入器的「内容就绪度」启发式**没有**复用它，只看
 * `constant === true` 或非空 `key`：
 *
 * - 导入摘要对一条 `@@activate` 条目给出 `potentiallyActivatableEntryCount: 0` 和一条
 *   `noTrigger`（「既没有触发词、也不是常驻」）；
 * - 而激活器在 `world-info.js:4763-4767` 的对应位置**先**处理装饰器、**后**才看
 *   `constant` 与关键词，于是这条条目每一轮都真的被激活。
 *
 * 同一份书，摘要说「不会生效」，实跑却生效 —— 这正是作者在界面上看到的自相矛盾。
 *
 * 修法是**共用同一份解析**：判据只能有一份，否则第二份迟早会跟第一份分叉。本模块是
 * 纯函数模块，不 import 任何东西，因此两个调用方（激活器、导入器）都不会产生循环依赖。
 *
 * ## 语义（逐行照抄源码，含一处看起来像 BUG 的行为）
 *
 * - 已知装饰器只有 `@@activate` 与 `@@dont_activate`（`world-info.js:100` 的
 *   `KNOWN_DECORATORS`）；
 * - 只有**以 `@@` 开头**的正文才会进入解析；
 * - `@@@` 前缀在「尚未兜底过」时**整行跳过**（既不记装饰器，也不因为这一行而重新赋值
 *   正文；正文仍由第一个非 `@@` 行决定 —— 所以 `@@@activate\nBODY` 的正文是 `BODY`，
 *   而装饰器是空的，激活器随后以 `no_keys` 排除它）；
 * - 未知装饰器置兜底位且**不记录**；
 * - 遇到第一行不以 `@@` 开头的行时，从该行起的剩余内容成为正文并结束解析；
 * - **整条正文只有装饰器行**时 `newContent` 不会被重新赋值，返回的正文仍是**原文**
 *   （源码 4560 初始化 `newContent = content`，4565-4581 的循环没有 else 分支可走）。
 *   这是源码的行为，不是本模块的遗漏：`@@activate`（无换行）在酒馆里会把字面量
 *   `@@activate` 当作正文注入，而 `@@activate\n` 的正文是空串、会走空正文那一关。
 *   {@link activationBodyOf} 与 {@link isBodyEmpty} 保留这个区别。
 *
 * @module compat/worldbook-decorators
 */

/**
 * 酒馆已知的正文装饰器（`world-info.js:100`）。
 *
 * 顺序与源码同：`@@activate` 在 `@@dont_activate` 之前。前缀匹配的写法意味着
 * `@@activate_extra` 也算 `@@activate` —— 这是源码 `startsWith` 的行为。
 *
 * @type {readonly string[]}
 */
export const KNOWN_DECORATORS = Object.freeze(['@@activate', '@@dont_activate'])

/** `@@activate` 的规范写法。 */
export const DECORATOR_ACTIVATE = '@@activate'

/** `@@dont_activate` 的规范写法。 */
export const DECORATOR_DONT_ACTIVATE = '@@dont_activate'

/**
 * 解析正文里的装饰器，逐行复刻 `world-info.js:4540-4586` 的 `parseDecorators`。
 *
 * @param {string} content - 条目正文。
 * @returns {{decorators: string[], content: string}} 装饰器与剥离后的正文。
 */
export function parseDecorators(content) {
  const isKnown = (data) => {
    let value = data
    if (value.startsWith('@@@')) value = value.substring(1)
    return KNOWN_DECORATORS.some((decorator) => value.startsWith(decorator))
  }
  if (typeof content !== 'string' || !content.startsWith('@@')) {
    return { decorators: [], content: typeof content === 'string' ? content : '' }
  }
  let newContent = content
  const lines = content.split('\n')
  const decorators = []
  let fallbacked = false
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].startsWith('@@')) {
      // 源码 4567-4569：`@@@` 前缀且**尚未兜底过**时整行跳过（既不记装饰器也不剥内容）。
      // 也就是说 `@@@activate` 单独出现在首行时**不生效**；`@@@` 的「兜底继续解析」
      // 语义只在前面出现过未知装饰器（fallbacked=true）之后才成立。
      if (lines[i].startsWith('@@@') && !fallbacked) continue
      if (isKnown(lines[i])) {
        // 源码 4571-4573：认识的装饰器一律记录，`@@@` 前缀去掉一个 `@`。
        decorators.push(lines[i].startsWith('@@@') ? lines[i].substring(1) : lines[i])
        fallbacked = false
      } else {
        // 源码 4574-4576：不认识的装饰器置兜底位，**不**记录。
        fallbacked = true
      }
    } else {
      newContent = lines.slice(i).join('\n')
      break
    }
  }
  return { decorators, content: newContent }
}

/**
 * 条目正文里的装饰器列表。
 *
 * @param {unknown} content - 条目正文（非字符串按空正文处理）。
 * @returns {string[]} 装饰器列表。
 */
export function decoratorsOf(content) {
  return parseDecorators(typeof content === 'string' ? content : '').decorators
}

/**
 * 条目是否带某个装饰器。
 *
 * `@@@activate` 的兜底语义由 {@link parseDecorators} 负责，这里只做成员判定。
 *
 * @param {unknown} content - 条目正文。
 * @param {string} decorator - 装饰器写法。
 * @returns {boolean} 带该装饰器返回 `true`。
 */
export function hasDecorator(content, decorator) {
  return decoratorsOf(content).some((value) => value.startsWith(decorator))
}

/**
 * **激活器实际会注入的正文**：剥离装饰器行之后的内容。
 *
 * 这是「就绪度」与「实跑」共用的同一个定义 —— 导入器不再自己拼一套。
 *
 * @param {unknown} content - 条目正文。
 * @returns {string} 剥离后的正文（源码在整条正文只有装饰器行时返回原文）。
 */
export function activationBodyOf(content) {
  return parseDecorators(typeof content === 'string' ? content : '').content
}

/**
 * 剥离装饰器后的正文是否为空。
 *
 * 判据与激活器组装阶段的那一关同向：激活器读的是 `!entry.content`
 * （`worldbook-activate.js` 的预算阶段，对应源码 5088-5091 / 4939-4940），
 * 而 `entry.content` 已经是 `parseDecorators` 的产物。因此这里用**真值判定**
 * 而不是 `trim()`：`'@@activate\n\n'` 的正文是 `'\n'`，在酒馆里**是**一条有正文的
 * 条目（会注入一个换行），把它判成空正文会造出与实跑相反的结论。
 *
 * @param {unknown} content - 条目正文。
 * @returns {boolean} 正文为空返回 `true`。
 */
export function isBodyEmpty(content) {
  return !activationBodyOf(content)
}