/**
 * 变更计划的**受限写入执行器**：把已审阅的计划变成具体文件写集。
 *
 * 为什么必须有它：`phase-draft.js` / `volume-outline-draft.js` 产出的是**草案**，
 * `change-plan.js` 明确只读。于是"写进脚本保证不漏"这句承诺此前没有落点——
 * 驱动者只能靠会话来记忆"该写哪些文件、按什么顺序、失败了怎么恢复"。
 *
 * 本模块刻意**不做通用任务引擎**，只支持一个有限动作集：
 *
 * | 操作 | 语义 |
 * |---|---|
 * | `write-file` | 写入**已渲染好的完整内容**（角色卡、世界卡、清单…） |
 * | `merge-json` | 对既有 JSON 做受限合并（`set` / `append` / `append-unique-by`），用于立绘记录、交接记录这类"增量维护"的权威文件 |
 * | `append-generation-record` | 由计划字段**确定性**生成阶段生成记录（含实际写出的文件摘要），不重新调用模型 |
 * | `update-progress` | 确定性更新 `_meta/建库进度.json` 的阶段状态 |
 *
 * 它**不接受**任意 shell 命令，也不接受没有渲染内容的粗粒度 upsert：方案 10.2.2 要求
 * "先渲染出实际 Markdown 再计算作者审阅摘要"，否则作者确认的是笼统字段、执行时写下的
 * 却是另一份从未审阅过的正文。缺失渲染内容的操作会被 `PLAN_OPERATION_NOT_EXECUTABLE`
 * 明确拒绝，而不是"猜一个内容"。
 *
 * 来源首次归档（`_sources/`）不在本执行器权限内：那里由专用归档流程处理，
 * 普通写集对 `_sources/` 的连接一律拒绝。
 *
 * 移植说明：
 *
 * - Python 的 `with ProjectWriteLock(...)` 上下文管理器落成显式的 `acquire()` / `release()`
 *   一对方法（JS 没有 `with`）；
 * - `raise ValueError(f"{code}: {reason}")` 落成 `throw new NovelError(code, reason)`，
 *   `message` 形状保持 `"<CODE>: <原因>"`；
 * - 源实现里**没有稳定码**的 `raise ValueError("中文原因")` 落成 `throw new Error("中文原因")`：
 *   凭空造一个码会改变作者可见的文案形状，而文案本身是契约（§3.1）。
 *
 * @module story-bible/plan-execution
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative as pathRelative, resolve as pathResolve } from 'node:path'

import { issue } from '../lib/diagnostics.js'
import { errorMessage, NovelError } from '../lib/errors.js'
import { digestJson, sha256Text } from '../lib/hashing.js'
import { canonicalJson } from '../lib/json.js'
import { resolveAndValidateProjectPath } from '../lib/paths.js'
import { fileSha256, storyBibleDirOf, validatePlan, verifyPreconditions } from './change-plans.js'
import { atomicWriteText, jsonText, readJson } from './io.js'
import { CONTRACT_VERSION, objectPath } from './object-paths.js'
// The projection index belongs to the read side, but a write is the one moment
// that *knows* a projection went stale. Invalidating here — rather than waiting
// for the next reader to notice via mtime/size — is the difference between "the
// reader usually detects it" and "the writer guarantees it" (audit §6.2 step 4).
import { invalidateProjectFile } from '../host/project-service.js'
import {snapshotDigest} from './p-phases.js'

/** 事务日志目录（相对 story-bible 根）。 */
export const JOURNAL_DIR = '_meta/事务日志'
/** 项目范围写锁文件名。 */
export const LOCK_NAME = '.write.lock'
/** 回滚内联保存原文的上限：超过它的文件只记摘要，并在回滚报告中要求人工处理。 */
export const BACKUP_LIMIT_BYTES = 1024 * 1024

/** 可执行动作集（其余操作一律拒绝，不做"尽力而为"的猜测）。 */
export const EXECUTABLE_OPERATIONS = Object.freeze([
  'write-file',
  'merge-json',
  'append-generation-record',
  'update-progress',
  'finalize-import',
])

/**
 * 写盘顺序：正文内容 → 生成记录 → 阶段进度 → 批次收尾。
 *
 * 方案 10.2.7 要求 `complete` 最后写：中途失败绝不能留下"阶段已完成"的假象。
 * `finalize-import` 排在最后是**提交屏障**：它重读实际文件、重算覆盖与摘要之后
 * 才写"导入完成"，因此不依赖文件名字典序（方案 2.7、步骤 09-3）。
 */
const _OPERATION_ORDER = Object.freeze({
  'write-file': 0,
  'merge-json': 0,
  'append-generation-record': 1,
  'update-progress': 2,
  'finalize-import': 3,
})

/** 禁止写入的前缀（相对 story-bible 根）。 */
const FORBIDDEN_WRITE_PREFIX = '_sources/'

/** 会被 merge-json 明确拒绝的顶层键：它们不是"条目"，乱合并会破坏文件语义。 */
const _MERGE_ALLOWED_KEYS = Object.freeze(new Set(['set', 'append', 'append_unique_by', 'replace']))

/**
 * 跨模块依赖，**仅供测试注入**。
 *
 * 源实现在函数体内惰性 import `tavern_extraction`（`finalize-import` 的批次复核）。
 * `tavern-extraction.js` 由另一分区移植，这里用 `node:module` 的同步加载器在首次使用时
 * 解析并记忆化；模块缺失时**大声失败**，不自己实现别人的模块。
 *
 * `utcNow` 是时间注入点（PORTING §5 规则 12：时间必须可注入以便测试）；生产环境保持 `null`。
 *
 * @type {{tavernExtraction: object|null, utcNow: (() => string)|null}}
 */
export const dependencies = {
  tavernExtraction: null,
  utcNow: null,
}

/** 惰性同步加载器，供尚未在同一批次落盘的兄弟模块使用。 */
const requireFromHere = createRequire(import.meta.url)

/**
 * 取 `tavern-extraction.js` 命名空间（记忆化）。
 *
 * 接线故障（兄弟模块未落盘）时抛出明确的中文错误：这不是诊断码，而是移植期的
 * 依赖缺失，调用方无法靠"猜一个内容"绕过。
 * @returns {object} `tavern-extraction.js` 的模块命名空间。
 * @throws {Error} 兄弟模块尚未落盘时。
 */
function tavernExtractionLayer() {
  if (!dependencies.tavernExtraction) {
    try {
      dependencies.tavernExtraction = requireFromHere('./tavern-extraction.js')
    } catch (error) {
      throw new Error(`tavern-extraction.js 尚未落盘，无法执行 finalize-import（接线故障）：${errorMessage(error)}`)
    }
  }
  return dependencies.tavernExtraction
}

/**
 * 从兄弟模块命名空间里取一个导出：优先 camelCase（PORTING §2 的命名契约），
 * 回退到 snake_case（源实现名）。两者都没有时大声失败——接线故障不能被静默吞掉。
 * @param {object} layer - 兄弟模块命名空间。
 * @param {string} camel - camelCase 导出名。
 * @param {string} snake - snake_case 导出名。
 * @returns {Function} 取到的导出。
 * @throws {Error} 两个名字都不存在时。
 */
function pickExport(layer, camel, snake) {
  const found = layer?.[camel] ?? layer?.[snake]
  if (typeof found !== 'function') {
    throw new Error(`tavern-extraction.js 未导出 ${camel}（接线故障）：finalize-import 无法完成批次复核`)
  }
  return found
}

/**
 * 是否是 JSON 对象（Python `Mapping` 的等价判定：排除 `null` 与数组）。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否为对象。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Python 的真值判定（`[]` / `{}` / `""` / `0` 都是假）。
 *
 * 必须显式实现：JS 里空数组与空对象都是**真**，而源实现在 `if not object_type and not object_id`
 * 这类地方依赖 Python 的真值语义。
 * @param {unknown} value - 值。
 * @returns {boolean} Python 意义上的真假。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value)
  if (typeof value === 'string') return value !== ''
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Python `str()` 的等价文本。
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  return String(value)
}

/**
 * Python `repr()` 的等价文本（仅用于诊断文案里的取值回显）。
 * @param {unknown} value - 值。
 * @returns {string} repr 文本。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'nan'
    if (value === Infinity) return 'inf'
    if (value === -Infinity) return '-inf'
    return String(value)
  }
  if (typeof value !== 'string') return String(value)
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = quote
  for (const character of value) {
    if (character === '\\') out += '\\\\'
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (character === quote) out += `\\${character}`
    else out += character
  }
  return `${out}${quote}`
}

/**
 * Python 字符串比较（码点序），用于 `sorted()` 的等价排序。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 比较结果。
 */
function compareCodePoints(left, right) {
  const a = [...String(left)]
  const b = [...String(right)]
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const ac = a[index].codePointAt(0)
    const bc = b[index].codePointAt(0)
    if (ac !== bc) return ac < bc ? -1 : 1
  }
  if (a.length === b.length) return 0
  return a.length < b.length ? -1 : 1
}

/**
 * 去重后按码点序排序（Python `sorted(set(values))`）。
 * @param {Iterable<unknown>} values - 值集合。
 * @returns {string[]} 排序后的字符串数组。
 */
function sortedUnique(values) {
  const seen = new Set()
  const out = []
  for (const value of values) {
    const key = typeof value === 'string' ? value : String(value)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out.sort(compareCodePoints)
}

/**
 * `copy.deepcopy` 的等价实现（仅处理 JSON 可表达的数据）。
 * @template T
 * @param {T} value - 值。
 * @returns {T} 深拷贝。
 */
function deepCopy(value) {
  if (value === null || value === undefined) return value
  if (typeof value !== 'object') return value
  return structuredClone(value)
}

/**
 * 写入未通过门禁（带结构化诊断，便于调用方按代码分支）。
 *
 * `issues` 保留结构化诊断：调用方常需要按**代码**分支（例如把 `PLAN_PATH_ESCAPE`
 * 与 `PLAN_NOT_APPROVED` 区分开重试策略），只看一句拼接消息做不到。
 */
export class ExecutionError extends Error {
  /**
   * @param {string} message - `CODE: 说明` 拼接后的消息。
   * @param {Array<Record<string, string>>} [issues] - 结构化诊断（默认空数组）。
   */
  constructor(message, issues = []) {
    super(message)
    this.name = 'ExecutionError'
    this.issues = [...issues]
  }
}

/**
 * 把门禁诊断拼成 {@link ExecutionError}（消息带 `CODE: 说明` 前缀，结构保留在 `issues`）。
 * @param {Iterable<Record<string, string>>} issues - 门禁诊断。
 * @returns {ExecutionError} 待抛出的错误。
 */
function executionError(issues) {
  const problems = [...issues]
  return new ExecutionError(
    problems.map((item) => `${item.code}: ${item.message}`).join('; '),
    problems,
  )
}

/**
 * 当前 UTC 时刻，形如 `2026-06-01T12:34:56+00:00`（Python
 * `datetime.now(timezone.utc).isoformat(timespec="seconds")` 的等价输出）。
 * @returns {string} ISO-8601 秒精度时间戳（UTC 偏移写作 `+00:00`）。
 */
export function utcNow() {
  if (typeof dependencies.utcNow === 'function') return dependencies.utcNow()
  return `${new Date().toISOString().slice(0, 19)}+00:00`
}

// --------------------------------------------------------------------------- //
// 计划 → 具体文件写集
// --------------------------------------------------------------------------- //

/**
 * 文件**字节**的 sha256，与 `change-plans.fileSha256` 同一口径。
 *
 * 必须与"写完再算一次"的口径一致：早先这里算的是 `digest_json({"content": …})`，
 * 于是计划里声明的摘要永远不等于落盘文件的摘要，第一次写入就会自判失败。
 * @param {string} content - 完整文件文本。
 * @returns {string} 64 位小写十六进制摘要。
 */
function contentSha256(content) {
  return sha256Text(content)
}

/**
 * 把 change_set 条目里的路径解析成项目根相对路径。
 *
 * 计划里的路径有两种写法：相对项目根（`story-bible/x.md`）或相对 story-bible
 * （`x.md`）。两种都必须支持——但**只能有一种解释**，所以这里按前缀判定，
 * 不做"两种都试一遍"的兜底。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @param {Record<string, unknown>} item - change_set 条目。
 * @returns {string|undefined} 项目根相对路径；`path` 缺失或非法时返回 `undefined`。
 */
function relativePathOf(plan, item) {
  const raw = item.path
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const normalised = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  const directory = storyBibleDirOf(plan)
  if (normalised === directory || normalised.startsWith(`${directory}/`)) return normalised
  return `${directory}/${normalised}`
}

/**
 * `write-file` 若声明了对象身份，路径必须是**唯一路由函数**算出来的那一个。
 *
 * 这是"写入者必须调用同一个 object_path"的机器化检查：任何一处自己拼
 * `characters/<卷>/<id>.md`，只要与路由结论不同就会在这里被拦下。
 * @param {string} relative - 项目根相对路径。
 * @param {Record<string, unknown>} item - change_set 条目。
 * @returns {Array<Record<string, string>>} 诊断列表（空表示路由一致）。
 */
function checkObjectRouting(relative, item) {
  const objectType = pyTruthy(item.object_type) ? item.object_type : item.type
  const objectId = item.object_id
  if (!pyTruthy(objectType) && !pyTruthy(objectId)) return []
  if (!(typeof objectType === 'string' && typeof objectId === 'string' && objectId.trim() !== '')) {
    return [issue('PLAN_OBJECT_IDENTITY_INCOMPLETE', 'change_set',
      '声明了 object_type / object_id 就必须两个都给，否则无法核对路由')]
  }
  const scope = item.scope
  const volume = item.volume
  const expectedTail = objectPath(objectType, { scope, volume, objectId })
  if (expectedTail === undefined || expectedTail === null) {
    return [issue('PLAN_OBJECT_ROUTING_INVALID', 'change_set',
      `无法为 ${objectType} / ${objectId} 计算路由（scope=${pyRepr(scope)} volume=${pyRepr(volume)}）；`
      + '卷号必须是 volume-NN，global 只能是明确登记的作用域')]
  }
  if (!relative.replace(/\\/g, '/').endsWith(`/${expectedTail}`)) {
    return [issue(
      'OBJECT_DIRECTORY_MISMATCH', 'change_set',
      `对象 ${objectId} 的路径与唯一路由不一致：计划写 ${relative}，路由要求 …/${expectedTail}`,
    )]
  }
  return []
}

/**
 * 把计划的 change_set 摊成具体文件写集；返回 `[写集, 诊断]`。
 *
 * 写集条目形如：
 *
 * ```js
 * { relative: 'story-bible/characters/volume-01/CHAR-A-V01.md',
 *   operation: 'write-file', order: 0, index: 0, spec: {...},
 *   content: '...', content_digest: '...' }
 * ```
 *
 * 纯计算、无副作用：不读磁盘、不写文件。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @returns {[Array<Record<string, unknown>>, Array<Record<string, string>>]} 写集与诊断。
 */
export function planWrites(plan) {
  /** @type {Array<Record<string, string>>} */
  const issues = []
  /** @type {Array<Record<string, unknown>>} */
  const writes = []
  const changeSet = plan.change_set
  if (!Array.isArray(changeSet)) {
    return [[], [issue('PLAN_INVALID', 'change_set', 'change_set 必须是数组')]]
  }
  for (let index = 0; index < changeSet.length; index += 1) {
    const item = changeSet[index]
    const where = `change_set[${index}]`
    if (!isMapping(item)) {
      issues.push(issue('PLAN_INVALID', where, '变更项必须是对象'))
      continue
    }
    const operation = item.operation
    if (!EXECUTABLE_OPERATIONS.includes(operation)) {
      issues.push(issue(
        'PLAN_OPERATION_NOT_EXECUTABLE', where,
        `执行器不支持操作 ${pyRepr(operation)}；可执行动作集是 `
        + `${EXECUTABLE_OPERATIONS.join('、')}。`
        + '需要写正文卡的操作必须携带已渲染好的 content（不能在执行时再生成）',
      ))
      continue
    }
    const relative = relativePathOf(plan, item)
    if (relative === undefined) {
      issues.push(issue('PLAN_PATH_INVALID', where, '变更项缺少有效 path'))
      continue
    }
    issues.push(...checkObjectRouting(relative, item))
    /** @type {Record<string, unknown>} */
    const entry = {
      relative,
      operation: String(operation),
      order: _OPERATION_ORDER[String(operation)],
      index,
      spec: { ...item },
    }
    if (operation === 'write-file' || operation === 'merge-json') {
      const content = item.content
      if (typeof content !== 'string') {
        // 这是本执行器最重要的一条拒绝：没有渲染内容的粗粒度 upsert
        // 一旦放行，等于用"作者没看过的那份正文"覆盖已确认设定。
        issues.push(issue(
          'PLAN_OPERATION_NOT_EXECUTABLE', where,
          `操作 ${operation} 必须携带已渲染好的 content（对模型产出的文字先做结构化`
          + '校验并渲染出实际 Markdown，再计算作者审阅摘要）',
        ))
        continue
      }
      const declared = item.content_digest
      const actual = contentSha256(content)
      if (typeof declared === 'string' && declared !== actual) {
        issues.push(issue(
          'PLAN_CONTENT_DIGEST_MISMATCH', where,
          `计划里声明的 content_digest 与实际内容不一致（声明 ${declared.slice(0, 12)}…，`
          + `实际 ${actual.slice(0, 12)}…）：内容在计划生成之后被改过，必须重新审阅`,
        ))
        continue
      }
      entry.content = content
      entry.content_digest = actual
      if (operation === 'merge-json') {
        // 合并规格以 JSON 文本随计划一起被作者审阅：它是**数据**，不是模型正文，
        // 所以这里解析失败就是计划错了，而不是"执行时再生成一份"。
        let spec
        try {
          spec = JSON.parse(content)
        } catch (error) {
          issues.push(issue('PLAN_CONTENT_INVALID', where,
            `merge-json 的 content 必须是合法 JSON：${errorMessage(error)}`))
          continue
        }
        if (!isMapping(spec)) {
          issues.push(issue('PLAN_CONTENT_INVALID', where,
            'merge-json 的 content 必须是 JSON 对象'))
          continue
        }
        entry.merge_spec = { ...spec }
      }
    } else {
      entry.content = null
      entry.content_digest = null
    }
    writes.push(entry)
  }
  /** @type {Map<string, Record<string, unknown>>} */
  const deduped = new Map()
  for (const entry of writes) {
    const key = String(entry.relative)
    if (deduped.has(key)) {
      issues.push(issue(
        'PLAN_DUPLICATE_WRITE', 'change_set',
        `同一目标文件在一次事务里被写两次：${key}；`
        + '计划必须给出唯一终结内容',
      ))
      continue
    }
    deduped.set(key, entry)
  }
  const ordered = [...deduped.values()].sort((left, right) => {
    const byOrder = left.order - right.order
    if (byOrder !== 0) return byOrder
    const byPath = compareCodePoints(String(left.relative).toLowerCase(), String(right.relative).toLowerCase())
    if (byPath !== 0) return byPath
    return left.index - right.index
  })
  // 提交屏障：`finalize-import` 必须排在所有写入之后。它是"导入完成"的唯一写出点，
  // 前面若还有别的写集条目，状态就会早于实际内容生效（方案 2.7、步骤 09-3）。
  const finalizeIndex = []
  for (let index = 0; index < ordered.length; index += 1) {
    if (ordered[index].operation === 'finalize-import') finalizeIndex.push(index)
  }
  if (finalizeIndex.length > 0 && finalizeIndex[finalizeIndex.length - 1] !== ordered.length - 1) {
    const last = finalizeIndex[finalizeIndex.length - 1]
    const trailing = ordered.slice(last + 1, last + 6).map((entry) => String(entry.relative))
    issues.push(issue(
      'PLAN_FINALIZE_NOT_LAST', 'change_set',
      `finalize-import 之后仍有写入项（${trailing.join('、')}）；`
      + '批次收尾必须是最后一次写入，否则『导入完成』会早于实际内容生效',
    ))
  }
  return [ordered, issues]
}

// --------------------------------------------------------------------------- //
// 受限 JSON 合并
// --------------------------------------------------------------------------- //

/**
 * JSON Pointer 里禁止出现的分量。
 *
 * 这三个名字不是"文档里的普通键"：普通对象上 `'__proto__' in {}`、`'constructor' in {}`
 * 都为真，于是按指针遍历会**顺着原型链**走出去——`/__proto__/x` 取到的是
 * `Object.prototype`，随后的赋值就落在**全局对象**上（进程里每一个对象都凭空多出一个
 * `x`），而写出的 JSON 文件里什么都看不到。指针来自计划里的数据，必须在这里挡掉。
 */
const FORBIDDEN_POINTER_PARTS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']))

/**
 * 把 JSON Pointer 拆成路径分量（解 `~1` → `/`、`~0` → `~`）。
 * @param {string} pointer - JSON Pointer。
 * @returns {string[]} 路径分量。
 * @throws {Error} 指针含 {@link FORBIDDEN_POINTER_PARTS} 里的分量时。
 */
function jsonPointerParts(pointer) {
  let text = String(pointer).trim()
  if (text.startsWith('/')) text = text.slice(1)
  if (text === '') return []
  const parts = text.split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
  for (const part of parts) {
    if (FORBIDDEN_POINTER_PARTS.has(part)) {
      throw new Error(
        `指针 ${pointer} 含禁止的分量 ${part}：它会顺着原型链改到全局对象上，`
        + '而不是写进文档字段',
      )
    }
  }
  return parts
}

/**
 * 按 JSON Pointer 取值；路径不存在时返回 `undefined`。
 * @param {unknown} document - 目标文档。
 * @param {string} pointer - JSON Pointer。
 * @returns {unknown} 取到的值，或 `undefined`。
 * @throws {Error} 指针含禁止分量（见 {@link jsonPointerParts}）时。
 */
function jsonPointerGet(document, pointer) {
  let current = document
  for (const part of jsonPointerParts(pointer)) {
    if (isMapping(current)) {
      current = current[part]
    } else if (Array.isArray(current)) {
      if (!/^[0-9]+$/.test(part) || Number(part) >= current.length) return undefined
      current = current[Number(part)]
    } else {
      return undefined
    }
  }
  return current
}

/**
 * 在既有结构上按指针赋值；中间缺失的对象会被创建，缺失的父级列表报错。
 *
 * 为什么缺失的**列表**父级不自动创建：从 0 号位置插进去等于默默改变既有条目顺序，
 * 那是"看起来成功、实际改了别的东西"。宁可报错让人写清 `append`。
 * @param {unknown} document - 目标文档（就地修改）。
 * @param {string} pointer - JSON Pointer。
 * @param {unknown} value - 待写入的值（调用方负责先深拷贝）。
 * @returns {void}
 * @throws {Error} 指针为空、含禁止分量（`__proto__` / `constructor` / `prototype`）、
 *   父级缺失、下标越界或父级非容器时（源实现是裸 `ValueError`，
 *   因此这里保持**没有稳定码**的普通错误，文案逐字不变）。
 */
function jsonPointerSet(document, pointer, value) {
  const parts = jsonPointerParts(pointer)
  if (parts.length === 0) {
    throw new Error('set 的指针不能为空（不接受整体替换：那等于绕过合并语义）')
  }
  let current = document
  for (const part of parts.slice(0, -1)) {
    if (isMapping(current)) {
      if (!(part in current) || current[part] === null) current[part] = {}
      current = current[part]
    } else if (Array.isArray(current)) {
      if (!/^[0-9]+$/.test(part) || Number(part) >= current.length) {
        throw new Error(`指针 ${pointer} 的父级列表元素不存在：${part}`)
      }
      current = current[Number(part)]
    } else {
      throw new Error(`指针 ${pointer} 中途遇到非容器值：${part}`)
    }
  }
  const last = parts[parts.length - 1]
  if (isMapping(current)) {
    current[last] = value
  } else if (Array.isArray(current)) {
    if (!/^[0-9]+$/.test(last) || Number(last) >= current.length) {
      throw new Error(`指针 ${pointer} 的列表下标越界：${last}`)
    }
    current[Number(last)] = value
  } else {
    throw new Error(`指针 ${pointer} 的父级不是容器`)
  }
}

/**
 * 取一个条目的**去重标记**（`append-unique-by` 用）；无法参与去重时返回 `null`。
 *
 * `null` 是"没有标记"的哨兵，而调用方正是用 `marker !== null` 来跳过去重判断。
 * 这里必须用**自有键**判断，不能直接 `canonicalJson(item[key])`：条目没有该键时
 * `item[key]` 是 `undefined`，而 `canonicalJson(undefined)` 是字符串 `"null"`——
 * 那不等于 `null`，于是"没有键"的条目会被当成"同一个键"，第二个起全部被静默丢弃
 * （一次 append 只落进第一条）。缺键就是缺键，不该参与按该键去重。
 *
 * @param {unknown} item - 待判定条目。
 * @param {string} key - 去重键名。
 * @returns {string|null} 标记，或 `null`（条目不是对象，或没有该键）。
 */
function uniqueMarker(item, key) {
  if (!isMapping(item) || !Object.hasOwn(item, key)) return null
  return canonicalJson(item[key])
}

/**
 * 按 `set` / `append` / `append-unique-by` 生成合并后的完整文档。
 *
 * 纯函数：不读磁盘、不写文件；`current` 不会被就地修改（内部先深拷贝）。
 * @param {unknown} current - 既有文档（`null` / 缺失时按空对象处理）。
 * @param {Record<string, unknown>} spec - 合并规格。
 * @returns {unknown} 合并后的完整文档。
 * @throws {Error} 规格含未知键、形状非法或指针无法定位时（源实现是裸 `ValueError`，
 *   文案逐字保留，不附加诊断码）。
 */
export function mergeJsonDocument(current, spec) {
  const unknown = [...new Set(Object.keys(spec))].filter((key) => !_MERGE_ALLOWED_KEYS.has(key))
  if (unknown.length > 0) {
    throw new Error(
      `merge-json 不接受键：${unknown.sort(compareCodePoints).join('、')}（只支持 `
      + `${[..._MERGE_ALLOWED_KEYS].sort(compareCodePoints).join('、')}）`,
    )
  }
  let document = deepCopy(current)
  if (document === null || document === undefined) document = {}
  if (!isMapping(document)) {
    throw new Error('merge-json 的目标必须是 JSON 对象')
  }
  document = { ...document }

  const sets = spec.set
  if (sets !== null && sets !== undefined) {
    if (!isMapping(sets)) {
      throw new Error('merge-json.set 必须是 {指针: 值} 对象')
    }
    for (const pointer of Object.keys(sets)) {
      jsonPointerSet(document, String(pointer), deepCopy(sets[pointer]))
    }
  }

  const appends = spec.append
  if (appends !== null && appends !== undefined) {
    if (!isMapping(appends)) {
      throw new Error('merge-json.append 必须是 {指针: 条目数组} 对象')
    }
    for (const pointer of Object.keys(appends)) {
      const values = appends[pointer]
      if (!Array.isArray(values)) {
        throw new Error(`merge-json.append[${pointer}] 必须是数组`)
      }
      const existing = jsonPointerGet(document, String(pointer))
      if (existing === null || existing === undefined) {
        jsonPointerSet(document, String(pointer), values.map((item) => deepCopy(item)))
        continue
      }
      if (!Array.isArray(existing)) {
        throw new Error(`merge-json.append[${pointer}] 的目标不是数组`)
      }
      for (const item of values) existing.push(deepCopy(item))
    }
  }

  const uniqueBy = spec.append_unique_by
  if (uniqueBy !== null && uniqueBy !== undefined) {
    if (!isMapping(uniqueBy)) {
      throw new Error('merge-json.append_unique_by 必须是 {指针: {key, items}} 对象')
    }
    for (const pointer of Object.keys(uniqueBy)) {
      const payload = uniqueBy[pointer]
      if (!isMapping(payload) || typeof payload.key !== 'string') {
        throw new Error(`merge-json.append_unique_by[${pointer}] 必须给出 key`)
      }
      const items = payload.items
      if (!Array.isArray(items)) {
        throw new Error(`merge-json.append_unique_by[${pointer}] 必须给出 items 数组`)
      }
      let existing = jsonPointerGet(document, String(pointer))
      if (existing === null || existing === undefined) {
        jsonPointerSet(document, String(pointer), [])
        existing = jsonPointerGet(document, String(pointer))
      }
      if (!Array.isArray(existing)) {
        throw new Error(`merge-json.append_unique_by[${pointer}] 的目标不是数组`)
      }
      const key = payload.key
      const seen = new Set(
        existing.map((item) => uniqueMarker(item, key)).filter((marker) => marker !== null),
      )
      for (const item of items) {
        const marker = uniqueMarker(item, key)
        if (marker !== null && seen.has(marker)) continue
        existing.push(deepCopy(item))
        if (marker !== null) seen.add(marker)
      }
    }
  }

  const replacements = spec.replace
  if (replacements !== null && replacements !== undefined) {
    // 整体替换是个危险动作：它会让"作者确认过的合并语义"退化成整文件覆盖。
    // 只允许显式声明整替换的场景（例如清单重建），并且必须在计划里说清。
    if (!isMapping(replacements) || replacements.allow !== true) {
      throw new Error('merge-json.replace 只接受 {allow: true, value: <文档>} 形式')
    }
    if (!('value' in replacements)) {
      throw new Error('merge-json.replace 缺少 value')
    }
    document = deepCopy(replacements.value)
  }
  return document
}

// --------------------------------------------------------------------------- //
// 确定性动作：生成记录与阶段进度
// --------------------------------------------------------------------------- //

/**
 * 由计划字段确定性生成一条阶段生成记录（不调用模型，不生成新正文）。
 *
 * `artifact_digests` 记的是**本次事务实际写出的内容摘要**（计划阶段就已算出、写入后
 * 再核验一致），不是"计划里声称的摘要"。
 * @param {Record<string, unknown>} item - change_set 条目（`spec`）。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @param {Record<string, string>} written - 已算出的「项目根相对路径 → 内容摘要」。
 * @param {string} directory - story-bible 目录名。
 * @returns {Record<string, unknown>} 生成记录负载（`null` / `undefined` 字段被丢弃）。
 */
function recordPayload(item, plan, written, directory, previous) {
  /** @type {Record<string, unknown>} */
  const payload = {
    version: 1,
    phase: item.phase,
    status: 'confirmed',
    source_ids: sortedUnique(Array.isArray(item.source_ids) ? item.source_ids : []),
    read_set: sortedUnique(Array.isArray(plan.read_set) ? plan.read_set : []),
    artifact_paths: Object.keys(written).sort(compareCodePoints)
      .map((path) => (path.startsWith(`${directory}/`) ? path.slice(directory.length + 1) : path)),
    artifact_digests: Object.fromEntries(
      Object.keys(written).sort(compareCodePoints).map((key) => [
        key.startsWith(`${directory}/`) ? key.slice(directory.length + 1) : key,
        written[key],
      ]),
    ),
    input_digest: item.input_digest,
    plan_digest: plan.plan_digest,
    confirmed_at: pyTruthy(item.confirmed_at) ? item.confirmed_at : utcNow(),
    open_decisions: deepCopy(Array.isArray(item.open_decisions) ? item.open_decisions : []),
    invalidates: deepCopy(Array.isArray(item.invalidates) ? item.invalidates : []),
  }
  for (const key of ['phase_title', 'draft_digest', 'preset_name', 'preset_digest', 'preset_order_id',
    'subphase', 'volume_id', 'confirmed_fields', 'source_selector', 'refinement_round', 'authoring_policy_digest', 'authoring_policy_revision']) {
    if (key in item) payload[key] = deepCopy(item[key])
  }
  // A reviewed transaction can rewrite its own input (volume arcs and character
  // states). Retain the reviewed digest and also bind the approved output image.
  if (plan.scope?.kind === 'volume-outline' && plan.source_snapshot?.fingerprints) {
    const snapshot=deepCopy(plan.source_snapshot)
    const replacements={...(previous?.approved_replacements??{})}
    snapshot.fingerprints=snapshot.fingerprints.map(entry=>{
      const digest=written[entry.path]
      if(!digest)return entry
      const relative=entry.path.startsWith(`${directory}/`)?entry.path.slice(directory.length+1):entry.path
      replacements[relative]={from:replacements[relative]?.from??entry.sha256,to:digest}
      return {...entry,sha256:digest,state:'file'}
    })
    const beat=`${directory}/volumes/${plan.scope.volume_id}/阶段节拍.md`
    if(plan.scope.subphase==='P6c'&&written[beat]&&!snapshot.fingerprints.some(entry=>entry.path===beat))snapshot.fingerprints.push({path:beat,sha256:written[beat],state:'file'})
    snapshot.fingerprints.sort((a,b)=>a.path.toLowerCase().localeCompare(b.path.toLowerCase(),'en')||a.path.localeCompare(b.path,'en'))
    payload.effective_input_digest=snapshotDigest(snapshot,item.phase??plan.scope.subphase)
    payload.approved_replacements=replacements
  }
  /** @type {Record<string, unknown>} */
  const cleaned = {}
  for (const key of Object.keys(payload)) {
    const value = payload[key]
    if (value === null || value === undefined) continue
    cleaned[key] = value
  }
  return cleaned
}

/**
 * 确定性推进 `_meta/建库进度.json`。
 *
 * 只做"计划里写清楚的那些状态变化"，不做任何推断：完成状态、解锁阶段、确认摘要与
 * 待决项都必须在计划里明文给出。这样"应用了这条计划"与"进度文件变成了什么"之间
 * 没有任何模型自由度。
 * @param {unknown} current - 既有进度文档（非对象时按空对象处理）。
 * @param {Record<string, unknown>} item - change_set 条目（`spec`）。
 * @returns {Record<string, unknown>} 推进后的完整进度文档。
 * @throws {Error} 缺少 `phase` / `to_status` 或前置状态不符时（源实现是裸 `ValueError`，
 *   文案逐字保留，不附加诊断码）。
 */
function progressPayload(current, item) {
  let document = isMapping(current) ? deepCopy(current) : {}
  document = { ...document }
  let phases = isMapping(document.phases) ? document.phases : {}
  phases = Object.fromEntries(Object.keys(phases).map((key) => [
    String(key),
    isMapping(phases[key]) ? { ...phases[key] } : {},
  ]))
  const phase = item.phase
  if (typeof phase !== 'string' || phase === '') {
    throw new Error('update-progress 必须给出 phase')
  }
  if (!(phase in phases)) phases[phase] = {}
  const entry = phases[phase]
  const toStatus = item.to_status
  if (typeof toStatus !== 'string' || toStatus === '') {
    throw new Error('update-progress 必须给出 to_status')
  }
  const fromStatus = item.from_status
  if (typeof fromStatus === 'string' && pyTruthy(entry.status) && entry.status !== fromStatus) {
    throw new Error(
      `${phase} 当前状态是 ${pyText(entry.status)}，计划假定的是 ${fromStatus}；`
      + '进度已在计划之后被推进过，请重新生成计划',
    )
  }
  entry.status = toStatus
  if (item.invalidate_downstream === true && /^P[0-5]$/.test(phase)) {
    for (const [name, downstream] of Object.entries(phases)) {
      if (/^P[0-6]/.test(name) && Number(name[1]) > Number(phase[1]) && downstream.status === 'complete') downstream.needs_review = true
    }
  }
  if (entry.needs_review === true && toStatus === 'complete') delete entry.needs_review
  if (Array.isArray(item.artifacts)) {
    entry.artifacts = sortedUnique(item.artifacts.map((path) => pyText(path)))
  }
  if (isMapping(item.subphase_artifacts)) {
    let subphases = isMapping(entry.subphases) ? entry.subphases : {}
    subphases = Object.fromEntries(Object.keys(subphases).map((key) => [
      String(key),
      isMapping(subphases[key]) ? { ...subphases[key] } : {},
    ]))
    for (const name of Object.keys(item.subphase_artifacts)) {
      const artifacts = item.subphase_artifacts[name]
      if (!(String(name) in subphases)) subphases[String(name)] = {}
      const child = subphases[String(name)]
      if (Array.isArray(artifacts)) {
        child.artifacts = sortedUnique(artifacts.map((path) => pyText(path)))
      }
      const fallback = 'status' in child ? child.status : 'complete'
      if (isMapping(item.subphase_status)) {
        child.status = String(name) in item.subphase_status ? item.subphase_status[String(name)] : fallback
      } else {
        child.status = fallback
      }
    }
    entry.subphases = subphases
  }
  if (typeof item.confirmed_digest === 'string') {
    entry.confirmed_digest = item.confirmed_digest
    document.last_confirmed_digest = item.confirmed_digest
  }
  if (isMapping(item.tavern_cards)) {
    entry.tavern_cards = deepCopy({ ...item.tavern_cards })
  }
  const decisions = item.open_decisions
  if (Array.isArray(decisions)) {
    const existing = document.open_decisions
    const merged = Array.isArray(existing) ? [...existing] : []
    for (const decision of decisions) {
      const text = isMapping(decision) ? decision.note : decision
      if (pyTruthy(text) && !merged.includes(text)) merged.push(text)
    }
    document.open_decisions = merged
  }
  phases[phase] = entry
  document.phases = phases
  if (!('version' in document)) document.version = 1
  const unlock = item.unlock_phase
  if (typeof unlock === 'string' && unlock !== '') {
    if (!(unlock in phases)) phases[unlock] = {}
    const target = phases[unlock]
    if (target.status === undefined || target.status === null || target.status === 'locked') {
      target.status = 'active'
    }
    phases[unlock] = target
    document.current_phase = unlock
  } else if (toStatus === 'complete') {
    document.current_phase = phase
  }
  if (toStatus === 'complete') {
    document.last_completed_phase = phase
  }
  return document
}

// --------------------------------------------------------------------------- //
// 事务
// --------------------------------------------------------------------------- //

/**
 * 事务日志目录。
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @returns {string} 日志目录路径。
 */
export function journalDir(storyBibleRoot) {
  return join(String(storyBibleRoot), ...JOURNAL_DIR.split('/'))
}

/**
 * 写锁文件路径。
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @returns {string} 锁文件路径。
 */
function lockPath(storyBibleRoot) {
  return join(String(storyBibleRoot), LOCK_NAME)
}

/**
 * 单调时钟（毫秒），用于锁超时判定（Python `time.monotonic()` 的等价物）。
 * @returns {number} 单调递增的毫秒计数。
 */
function monotonicMs() {
  return Number(process.hrtime.bigint()) / 1e6
}

/** `Atomics.wait` 用的休眠缓冲；同步休眠，避免引入计时器与事件循环依赖。 */
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

/**
 * 同步休眠。
 * @param {number} milliseconds - 毫秒数。
 * @returns {void}
 */
function sleepMs(milliseconds) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, milliseconds)
}

/**
 * 项目范围写锁（只保护 Story Bible 内的写入，不跨技能）。
 *
 * 用 `O_EXCL`（Node 的 `'wx'`）创建锁文件：同一时刻只有一个执行器能进写流程。
 * 这不是"分布式锁"，也不解决跨主机并发——它只把"两个终端同时应用同一批计划"
 * 从静默覆盖变成明确报错。
 *
 * 移植说明：Python 是 `with ProjectWriteLock(...)` 上下文管理器；JS 没有 `with`，
 * 因此落成显式的 `acquire()` / `release()`，调用方负责 `try/finally`。
 */
export class ProjectWriteLock {
  /**
   * @param {string} storyBibleRoot - story-bible 根目录。
   * @param {{timeout?: number}} [options] - `timeout` 为等待秒数（默认 0，即立即失败）。
   */
  constructor(storyBibleRoot, options = {}) {
    this.path = lockPath(storyBibleRoot)
    this.timeout = Math.max(0, Number(options.timeout ?? 0))
    this.acquired = false
  }

  /**
   * 获取写锁；已被占用且等待超时时抛出 `WRITE_LOCK_HELD`。
   * @returns {ProjectWriteLock} `this`（便于链式使用）。
   * @throws {ExecutionError} 锁被占用且等待超时时（`issues[0].code === 'WRITE_LOCK_HELD'`）。
   */
  acquire() {
    const deadline = monotonicMs() + this.timeout * 1000
    mkdirSync(dirname(this.path), { recursive: true })
    for (;;) {
      let handle = null
      try {
        handle = openSync(this.path, 'wx')
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        if (monotonicMs() >= deadline) {
          let detail = ''
          try {
            detail = readFileSync(this.path, 'utf8').trim()
          } catch {
            detail = ''
          }
          throw executionError([issue(
            'WRITE_LOCK_HELD', JOURNAL_DIR,
            `项目写锁已被占用：${basename(this.path)}`
            + (detail ? `（持有者信息：${detail}）` : '')
            + '。请确认没有另一个执行器在写入；确认后可删除该锁文件再重试',
          )])
        }
        sleepMs(50)
        continue
      }
      try {
        writeSync(handle, `pid=${process.pid} acquired_at=${utcNow()}\n`)
      } finally {
        closeSync(handle)
      }
      this.acquired = true
      return this
    }
  }

  /**
   * 释放写锁（幂等；清理失败不掩盖根因，与源实现一致）。
   * @returns {void}
   */
  release() {
    if (!this.acquired) return
    try {
      if (existsSync(this.path)) unlinkSync(this.path)
    } catch {
      // 清理失败不掩盖根因（源实现的 `except OSError: pass`）。
    }
    this.acquired = false
  }
}

/**
 * 事务 ID 由计划摘要派生：同一计划的重复执行落在同一份日志上，可被识别。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @returns {string} `txn-` 前缀的 16 位摘要。
 */
function transactionId(plan) {
  const seed = pyTruthy(plan.plan_digest) ? String(plan.plan_digest) : digestJson(plan)
  return `txn-${seed.slice(0, 16)}`
}

/**
 * 读取文本（`utf-8-sig`：带 BOM 时剥掉）；读不到时返回 `undefined`。
 * @param {string} path - 文件路径。
 * @returns {string|undefined} 文本或 `undefined`。
 */
function readTextOrNone(path) {
  try {
    const bytes = readFileSync(path)
    let text = bytes.toString('utf8')
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    return text
  } catch {
    return undefined
  }
}

/**
 * 文件内容的 sha256；文件不存在返回 `undefined`（表示"应当不存在"）。
 * @param {string} path - 文件路径。
 * @returns {string|null|undefined} 摘要、`null`（不是普通文件）或 `undefined`（读不到）。
 */
function fileDigest(path) {
  return fileSha256(path)
}

/**
 * 记录目标文件的**回滚素材**：原文（可读且不过大时）+ 摘要。
 * @param {string} target - 目标文件路径。
 * @returns {{before_digest: string|null, before_content: string|null, before_sha256: string|null}} 备份条目。
 */
function backupEntry(target) {
  const digest = fileDigest(target)
  if (digest === null || digest === undefined) {
    return { before_digest: null, before_content: null, before_sha256: null }
  }
  const content = readTextOrNone(target)
  let size = 0
  try {
    size = statSync(target).size
  } catch {
    size = 0
  }
  if (content === undefined || size > BACKUP_LIMIT_BYTES) {
    return { before_digest: digest, before_content: null, before_sha256: digest }
  }
  return { before_digest: digest, before_content: content, before_sha256: digest }
}

/**
 * 读 JSON；目标不是普通文件时返回 `undefined`。
 *
 * 注意：这里**不吞**解析错误——源实现在 `previous=read_json(target) if target.is_file() else None`
 * 处同样不吞，因此目标存在但不是 JSON 时会向上抛出（调用方按 `PLAN_CONTENT_INVALID` 拒绝）。
 * @param {string} target - 文件路径。
 * @returns {unknown} 解析后的值，或 `undefined`。
 */
function readJsonIfFile(target) {
  try {
    if (!statSync(target).isFile()) return undefined
  } catch {
    return undefined
  }
  return readJson(target)
}

/**
 * 算出某个写集条目的**最终内容**；这一步是纯计算，不落盘。
 *
 * `entry` 由 {@link planWrites} 构造，计划条目的字段被**展平**进来（`spec`）；
 * `_finalize_import_document` 之类的动作直接从 `entry` 读参数，因此这里再展平一次
 * 保证两层取值都拿得到，避免"计划里写了参数、执行时却读不到"的静默降级。
 * @param {Record<string, unknown>} entry - 写集条目。
 * @param {{project_root: string, plan: Record<string, unknown>, written: Record<string, string>,
 *   previous: unknown}} options - 项目根、计划、已算出的写集摘要与目标既有文档。
 * @returns {string} 最终文件文本。
 * @throws {Error} 未知操作时（源实现是裸 `ValueError`）。
 */
function materialise(entry, { project_root: projectRoot, plan, written, previous }) {
  const spec = isMapping(entry.spec) ? entry.spec : {}
  const merged = { ...spec, ...entry }
  const operation = merged.operation
  const target = join(projectRoot, String(merged.relative))
  if (operation === 'write-file') {
    return String(merged.content)
  }
  if (operation === 'merge-json') {
    const current = readJsonIfFile(target)
    const document = mergeJsonDocument(current === undefined ? null : current, merged.merge_spec)
    return jsonText(document)
  }
  if (operation === 'append-generation-record') {
    const payload = recordPayload(entry.spec, plan, written, storyBibleDirOf(plan), previous)
    if (isMapping(previous) && previous.plan_digest !== null && previous.plan_digest !== undefined
      && previous.plan_digest !== payload.plan_digest) {
      payload.supersedes = {
        plan_digest: previous.plan_digest,
        confirmed_at: previous.confirmed_at,
      }
    }
    return jsonText(payload)
  }
  if (operation === 'update-progress') {
    const current = readJsonIfFile(target)
    return jsonText(progressPayload(current === undefined ? null : current, entry.spec))
  }
  if (operation === 'finalize-import') {
    const current = readJsonIfFile(target)
    const document = mergeJsonDocument(
      current === undefined ? null : current,
      finalizeImportDocument(merged, { project_root: projectRoot, plan }),
    )
    return jsonText(document)
  }
  throw new Error(`未知操作：${operation}`)
}

/**
 * 写入阶段算出该条目**此刻**的最终内容。
 *
 * 只有 `finalize-import` 走这条路：它的全部意义就是"写完再复核"，所以必须在这一刻
 * 重读实际文件重算。其他动作一律使用 {@link materialise} 在准备阶段算好的内容——
 * 作者审阅的字节与实际写入的字节必须是同一份。
 * @param {Record<string, unknown>} entry - 事务日志中的写集条目。
 * @param {{project_root: string, plan: Record<string, unknown>}} options - 项目根与计划（此处传 journal）。
 * @returns {string} 最终文件文本。
 */
function materialiseAfterWrite(entry, { project_root: projectRoot, plan }) {
  const operation = entry.operation
  if (operation !== 'finalize-import') {
    return String(pyTruthy(entry.after_content) ? entry.after_content : '')
  }
  const spec = isMapping(entry.spec) ? entry.spec : {}
  const merged = { ...spec, ...entry }
  const target = join(projectRoot, String(entry.path))
  const current = readJsonIfFile(target)
  const document = mergeJsonDocument(
    current === undefined ? null : current,
    finalizeImportDocument(merged, { project_root: projectRoot, plan }),
  )
  return jsonText(document)
}

/**
 * 批次收尾：**重读实际文件**再决定"导入完成"。
 *
 * 这一步是执行器里唯一允许写 `导入状态.json` 的地方，也是 `complete` 的唯一来源
 * （方案 2.7、步骤 09-3/4）：它重算覆盖、重核摘要、重查角色落点，因此
 *
 * - 中途失败留下的 partial 不会被后续任何一步"补成 complete"；
 * - 作者手改过的产物会让摘要不一致，复核自动降级为 partial 并写明原因；
 * - 同一次导入重跑不会因为"计划里写着 complete"而跳过复核。
 * @param {Record<string, unknown>} entry - 写集条目（`spec` 已展平）。
 * @param {{project_root: string, plan: Record<string, unknown>}} options - 项目根与计划。
 * @returns {Record<string, unknown>} 合并进 `导入状态.json` 的合并规格。
 * @throws {Error} `tavern-extraction.js` 尚未落盘或未导出所需符号时（接线故障）。
 */
function finalizeImportDocument(entry, { project_root: projectRoot, plan }) {
  const tavernExtraction = tavernExtractionLayer()
  const importStatusDocument = pickExport(tavernExtraction, 'importStatusDocument', 'import_status_document')
  const verifyImportBatch = pickExport(tavernExtraction, 'verifyImportBatch', 'verify_import_batch')

  const storyBibleDirectory = storyBibleDirOf(plan)
  const storyBibleRoot = join(String(projectRoot), storyBibleDirectory)
  const batchId = String(pyTruthy(entry.batch_id) ? entry.batch_id : '')
  /** @type {Record<string, string>} */
  const expected = {}
  for (const path of Object.keys(isMapping(entry.expected) ? entry.expected : {})) {
    expected[String(path)] = String(entry.expected[path])
  }
  // 该条目自己就是"导入状态.json"：它此刻还没写出来，因此不列入"必须已落盘"的对象。
  // 同一批次重跑时它已经存在，那一份的核对由 prepare 阶段的前置摘要负责（before_digest），
  // 不在这里重复计数——否则收尾会永远差自己一个文件，批次永远到不了 complete。
  let report
  try {
    // 兄弟模块尚未落盘：这里按源实现的**关键字参数**形状传一个选项对象
    // （`story_bible_root` / `batch_id` / `expected` / `volume`），落盘后如有出入以
    // 实际签名为准——这条接线在 `finalize-import` 首次执行时才会暴露。
    report = verifyImportBatch({
      story_bible_root: storyBibleRoot,
      batch_id: batchId,
      expected,
      volume: entry.volume,
    })
  } catch (error) {
    // 复核本身失败 → 不写 complete。源实现只捕获 (OSError, ValueError, UnicodeError)；
    // JS 没有这套异常分类，因此这里捕获全部错误并把类型名写进原因，保持"大声失败"。
    report = {
      status: 'failed',
      complete: false,
      batch_id: batchId,
      objects: [],
      written: [],
      missing: Object.keys(expected).sort(compareCodePoints),
      mismatched: [],
      reasons: [`批次复核无法执行：${error?.constructor?.name ?? 'Error'}: ${errorMessage(error)}`],
      coverage: { ok: false },
    }
  }
  const document = importStatusDocument(
    report,
    {
      source_id: String(pyTruthy(entry.source_id) ? entry.source_id : ''),
      source_digest: String(pyTruthy(entry.source_digest) ? entry.source_digest : ''),
      volume: entry.volume,
    },
  )
  document.set['/verification'] = {
    algorithm: 'tavern-import-verification/1',
    checks: [
      'materials-coverage', 'object-digest', 'character-routing', 'source-pointer',
    ],
    problems: [...(Array.isArray(report.problems) ? report.problems : [])],
    stray_characters: [...(Array.isArray(report.stray_characters) ? report.stray_characters : [])],
  }
  return document
}

/**
 * 把计划摊成**具体文件写集 + 事务日志**（不落盘任何目标文件）。
 *
 * 返回 `[日志, 诊断]`；诊断非空时调用方不得进入写入阶段。
 *
 * `require_approval=false` 只用于 **dry-run 预览**：让作者在批准之前先看清"到底会写哪些
 * 文件、内容摘要是什么"。真正写入永远要求 `approval.status=approved`。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @param {string} projectRoot - 项目根目录。
 * @param {{confirmation?: string|null, require_approval?: boolean}} [options] - 确认摘要与批准要求。
 * @returns {[Record<string, unknown>, Array<Record<string, string>>]} 事务日志与诊断。
 */
export function prepareTransaction(plan, projectRoot, options = {}) {
  const confirmation = options.confirmation ?? null
  const requireApproval = options.require_approval ?? true
  const root = pathResolve(String(projectRoot))
  /** @type {Array<Record<string, string>>} */
  const issues = [...validatePlan(plan, { projectRoot: root })]
  if (issues.length > 0) {
    return [{}, issues]
  }
  const approval = isMapping(plan.approval) ? plan.approval : {}
  if (requireApproval && approval.status !== 'approved') {
    issues.push(issue('PLAN_NOT_APPROVED', 'approval',
      '执行前必须由作者批准该计划（approval.status=approved）'))
  }
  if (confirmation !== null && confirmation !== plan.plan_digest) {
    issues.push(issue('PLAN_CONFIRMATION_MISMATCH', 'plan_digest',
      '确认摘要与计划摘要不一致；计划内容已变化，必须重新审阅'))
  }
  if (approval.approved_digest !== null && approval.approved_digest !== undefined
    && approval.approved_digest !== plan.plan_digest) {
    issues.push(issue('PLAN_APPROVAL_DIGEST_MISMATCH', 'approval',
      '批准摘要与当前计划摘要不一致'))
  }
  const [writes, writeIssues] = planWrites(plan)
  issues.push(...writeIssues)
  const directory = storyBibleDirOf(plan)
  const mismatches = verifyPreconditions(plan, root)
  if (mismatches.length > 0) {
    for (const item of mismatches) {
      issues.push(issue('PLAN_PRECONDITION_MISMATCH', item.path,
        `${item.reason}（期望 ${item.expected}，实际 ${item.actual}）`))
    }
  }
  // 计划声明的前置条件必须覆盖全部写集目标：只写一部分等于没防住其余文件的静默覆盖。
  const declared = plan.preconditions
  if (isMapping(declared)) {
    const missingTargets = writes
      .filter((entry) => !(String(entry.relative) in declared))
      .map((entry) => String(entry.relative))
    if (missingTargets.length > 0) {
      issues.push(issue(
        'PLAN_PRECONDITION_INCOMPLETE', 'preconditions',
        `写集目标缺少前置摘要：${missingTargets.sort(compareCodePoints).slice(0, 5).join('、')}`,
      ))
    }
  }
  // 执行器写出的文件必须**全部**在 write_set 里声明过：计划里"写集"与"变更项"
  // 不一致时，作者看到的文件清单与实际写入就不是同一份。
  const declaredWrites = new Set(
    (Array.isArray(plan.write_set) ? plan.write_set : [])
      .filter((item) => typeof item === 'string')
      .map((item) => item.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')),
  )
  const undeclared = writes
    .filter((entry) => !declaredWrites.has(String(entry.relative)))
    .map((entry) => String(entry.relative))
  if (undeclared.length > 0) {
    issues.push(issue(
      'PLAN_WRITE_SET_INCOMPLETE', 'write_set',
      `以下文件会被写入但没有登记在 write_set：${undeclared.sort(compareCodePoints).slice(0, 5).join('、')}`,
    ))
  }
  if (issues.length > 0) {
    return [{}, issues]
  }

  /** @type {Record<string, unknown>} */
  const journal = {
    schema_version: 1,
    txn_id: transactionId(plan),
    // Python 的 `.get()` 缺失时是 `None`；落盘必须是 `null`，不能是 `undefined`
    // （`undefined` 会被序列化器整键丢掉，日志字节与源实现不一致）。
    plan_digest: plan.plan_digest ?? null,
    plan_mode: plan.mode ?? null,
    story_bible_dir: directory,
    status: 'prepared',
    created_at: utcNow(),
    files: [],
  }
  /** @type {Record<string, string>} */
  const writtenSoFar = {}
  for (const entry of writes) {
    const relative = String(entry.relative)
    const verdict = resolveAndValidateProjectPath(root, relative, 'write')
    if (!verdict.ok) {
      issues.push(issue('PLAN_PATH_ESCAPE', relative,
        `${verdict.code}: ${verdict.reason}`))
      continue
    }
    const relativeInBible = relative.startsWith(`${directory}/`)
      ? relative.slice(directory.length + 1)
      : relative
    if (relativeInBible.toLowerCase().startsWith(FORBIDDEN_WRITE_PREFIX.toLowerCase())) {
      issues.push(issue('PLAN_WRITE_PATH_FORBIDDEN', relative,
        `禁止写入路径：${relative}（_sources/ 由专用归档流程处理）`))
      continue
    }
    const target = join(root, relative)
    const backup = backupEntry(target)
    let content
    try {
      // `previous` **只有** `append-generation-record` 用得到（它据此判断本次记录
      // 是否取代上一次）。**不能无条件读**：`readJsonIfFile` 按源实现口径不吞解析
      // 错误，而 `write-file` 的目标常常是 **markdown** —— 无条件读会把一次完全
      // 正常的卡片写入判成 `PLAN_CONTENT_INVALID: JSON 无法解析：<卡>.md`。
      // `merge-json` 与 `update-progress` 在 {@link materialise} 内部自己读（那两个
      // 操作的目标本来就是 JSON，读失败是真错误）。
      content = materialise(entry, {
        project_root: root,
        plan,
        written: writtenSoFar,
        previous: entry.operation === 'append-generation-record' ? readJsonIfFile(target) : undefined,
      })
    } catch (error) {
      issues.push(issue('PLAN_CONTENT_INVALID', relative,
        `无法生成最终内容：${error?.constructor?.name ?? 'Error'}: ${errorMessage(error)}`))
      continue
    }
    const after = contentSha256(content)
    const declaredDigest = entry.content_digest
    // `write-file` 的 content_digest 是**最终文件**的摘要，必须一致；
    // `merge-json` 的 content_digest 是**合并规格**的摘要（作者审阅的就是那份规格），
    // 最终文档取决于执行时的现状，摘要由本次准备算出并写进事务日志。
    //
    // `finalize-import` 是第三类：它的内容**只能**在写入之后由真实文件算出
    // （见 {@link materialiseAfterWrite}）。准备阶段算出的那份只用于作者预览，
    // 执行阶段必须重算——否则"导入完成"又会退化成计划自报。
    if (declaredDigest !== null && declaredDigest !== undefined && declaredDigest !== after
      && entry.operation !== 'merge-json' && entry.operation !== 'finalize-import') {
      issues.push(issue('PLAN_CONTENT_DIGEST_MISMATCH', relative,
        '计划声明的 content_digest 与实际内容不一致'))
      continue
    }
    writtenSoFar[relative] = after
    journal.files.push({
      path: relative,
      operation: entry.operation,
      object_id: (isMapping(entry.spec) ? entry.spec.object_id : null) ?? null,
      order: entry.order,
      // 计划条目的原始参数必须随事务日志一起留存：`finalize-import` 之类的动作要在
      // **执行时**用它们重算（批次 ID、来源、预期摘要）。丢了它们只剩"执行时读不到参数"，
      // 于是复核会静默降级——那正是本方案要避免的失败模式。
      spec: { ...entry.spec },
      before_digest: backup.before_digest,
      before_sha256: backup.before_sha256,
      before_content: backup.before_content,
      after_digest: after,
      // 恢复需要"已写定的最终内容"：没有它就只能重渲染，而重渲染等于用新内容
      // 盖旧审阅。内容随日志落盘，事务 complete 之后会被裁掉以控制体积。
      after_content: content,
      state: 'pending',
    })
  }
  if (issues.length > 0) {
    return [{}, issues]
  }
  // 逐文件预期摘要一起进入 plan 级校验：作者看到的是"将要写出的每个字节的摘要"。
  /** @type {Record<string, string>} */
  const afterDigests = {}
  for (const item of journal.files) afterDigests[String(item.path)] = String(item.after_digest)
  journal.after_digests = afterDigests
  return [journal, []]
}

/**
 * 把事务日志落盘。
 *
 * 事务完成后裁掉 `after_content`（那个文件的旧版本不再需要，保留它只会让日志无限膨胀）；
 * `before_content` 始终保留：回滚要靠它，而回滚可能在任何时候发生。
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @param {Record<string, unknown>} journal - 事务日志。
 * @returns {string} 日志文件路径。
 */
function writeJournal(storyBibleRoot, journal) {
  /** @type {Record<string, unknown>} */
  const serialisable = {}
  for (const key of Object.keys(journal)) {
    if (key.startsWith('_')) continue
    serialisable[key] = journal[key]
  }
  const complete = serialisable.status === 'complete'
  /** @type {Array<Record<string, unknown>>} */
  const files = []
  for (const item of Array.isArray(journal.files) ? journal.files : []) {
    /** @type {Record<string, unknown>} */
    const entry = {}
    for (const key of Object.keys(item)) {
      if (key.startsWith('_')) continue
      entry[key] = item[key]
    }
    if (complete && entry.state === 'written') delete entry.after_content
    files.push(entry)
  }
  serialisable.files = files
  const path = join(journalDir(storyBibleRoot), `${journal.txn_id}.json`)
  return atomicWriteText(path, jsonText(serialisable))
}

/**
 * 把绝对路径渲染成 POSIX 形式（`Path.as_posix()` 的等价物）。
 * @param {string} path - 路径。
 * @returns {string} 正斜杠形式。
 */
function asPosix(path) {
  return String(path).replace(/\\/g, '/')
}

/**
 * 目标是否位于根目录之内（`Path.is_relative_to` 的等价物）。
 * @param {string} target - 目标路径。
 * @param {string} root - 根路径。
 * @returns {boolean} 是否在根内。
 */
function isRelativeTo(target, root) {
  const rel = pathRelative(root, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * 一个事务条目是否**还有待完成**。
 *
 * 判据是 `state` **不是终态**，不是「等于 `pending`」。
 *
 * `failed` 的条目同样有待完成 —— 它是一次写失败留下的记录，重跑就该重试它。
 * 早先 CLI 的 `--resume` 闸门与 `remaining` 都按 `state === 'pending'` 判定，
 * 于是一个写失败的条目**既不在 `remaining` 里，也永远不会被续跑重试**：
 * `--resume` 报「没有待完成的写入项」并以退出码 0 结束，而那个文件从来没有落盘。
 * 调用方（CI、上层自动化）只看退出码，会把它当成一次干净的成功。
 *
 * 终态有两个：`written`（已写定，续跑时按 `after_digest` 核验）与 `rolled-back`
 * （已被有意撤销）。`conflict` **不在**终态里：它表示外部改动，重跑时
 * `before_digest` 比对会再次把它拦下，不需要在这里预先排除。
 *
 * @param {Record<string, unknown>} item - 事务日志里的一条文件记录。
 * @returns {boolean} 有待完成时 true。
 */
export function isOutstanding(item) {
  const state = item?.state
  return state !== 'written' && state !== 'rolled-back'
}

/**
 * 逐文件写入；任何一步失败都留下**明确的 partial 状态与已写清单**。
 *
 * 副作用：写入目标文件与 `_meta/事务日志/<txn>.json`；`journal` 会被深拷贝后修改，
 * 调用方传入的对象不被就地改写（因此回滚前必须用 {@link loadJournal} 从磁盘重读）。
 * @param {Record<string, unknown>} journal - {@link prepareTransaction} 产出的日志。
 * @param {string} projectRoot - 项目根目录。
 * @param {{dry_run?: boolean}} [options] - `dry_run=true` 时只预览、不写任何文件。
 * @returns {Record<string, unknown>} 执行结果（`status` 为 `dry-run` / `partial` / `complete`）。
 */
export function executeTransaction(journal, projectRoot, options = {}) {
  const dryRun = options.dry_run ?? false
  const root = pathResolve(String(projectRoot))
  const storyBibleRoot = join(root, String(journal.story_bible_dir))
  if (dryRun) {
    let preview = {}
    for (const item of journal.files) {
      if (item.operation !== 'finalize-import') continue
      try {
        preview = finalizeImportDocument(item, {
          project_root: root,
          plan: { story_bible_dir: journal.story_bible_dir },
        }).set
      } catch {
        preview = {
          status: 'unavailable',
          reason: 'dry-run 预览无法在写入前完成复核',
        }
      }
    }
    return {
      txn_id: journal.txn_id,
      status: 'dry-run',
      root: asPosix(root),
      would_write: journal.files.map((item) => item.path),
      after_digests: { ...(isMapping(journal.after_digests) ? journal.after_digests : {}) },
      // 注意：dry-run 发生在写入之前，因此这里的 status 几乎总是 partial——
      // 它是"现在复核会是什么结果"，不是"执行后会是什么结果"。完成状态只能由执行后的
      // finalize-import 写出（方案 2.7、步骤 09）。
      would_finalize: preview,
      files: journal.files.map((item) => ({
        path: item.path,
        operation: item.operation,
        before_digest: item.before_digest,
        after_digest: item.after_digest,
      })),
      writes_files: false,
    }
  }
  journal = deepCopy(journal)
  journal.status = 'partial'
  journal.started_at = utcNow()
  const logPath = writeJournal(storyBibleRoot, journal)
  /** @type {string[]} */
  const written = []
  /** @type {{path: string, reason: string}|null} */
  let failed = null
  const ordered = [...journal.files].sort((left, right) => {
    const byOrder = left.order - right.order
    if (byOrder !== 0) return byOrder
    return compareCodePoints(String(left.path).toLowerCase(), String(right.path).toLowerCase())
  })
  for (const item of ordered) {
    const target = join(root, String(item.path))
    const current = fileDigest(target)
    // 续跑：`state === 'written'` 的条目在**上一次**运行里已经写完并通过摘要核验。
    // 它们必须按 `after_digest` 比对并原样接受，不能拿 `before_digest` 去比——
    // 文件写入之后磁盘上自然是 after 摘要，用 before 比会把"已经写完"误判成
    // "被外部改动"，于是续跑永远卡在第一个已写文件上（后面的文件一个也写不出去），
    // 并把该条目的 state 从 written 改成 conflict，**连回滚记录一起毁掉**：
    // 此后 `--rollback` 找不到任何 written 条目，会报"回滚完成"却什么都没还原。
    if (item.state === 'written') {
      if (current !== item.after_digest) {
        failed = {
          path: String(item.path),
          reason: '已写入的文件在续跑之前又被改动（可能由用户或另一个进程修改），本事务停止写入',
        }
        item.state = 'conflict'
        break
      }
      // 磁盘上已经是本事务写定的内容，无需重写，也无需改状态（回滚仍要靠它）。
      written.push(String(item.path))
      journal.written = [...written]
      continue
    }
    if (current !== item.before_digest) {
      failed = {
        path: String(item.path),
        reason: '目标在计划生成之后被改动（可能由用户或另一个进程修改），本事务停止写入',
      }
      item.state = 'conflict'
      break
    }
    let content
    try {
      const verdict = resolveAndValidateProjectPath(root, String(item.path), 'write')
      if (!verdict.ok) {
        throw new NovelError(verdict.code, verdict.reason)
      }
      content = materialiseAfterWrite(item, { project_root: root, plan: journal })
      atomicWriteText(target, content)
      // Invalidate before the post-write digest check, not after: the bytes are
      // already on disk at this point, so the cached projection is stale even if
      // the verification below then fails and this item is marked `failed`.
      invalidateProjectFile(root, String(item.path))
      const actual = fileDigest(target)
      if (actual !== contentSha256(content)) {
        throw new Error('写入后摘要与本次算出的内容不一致')
      }
    } catch (error) {
      failed = { path: String(item.path), reason: `${error?.constructor?.name ?? 'Error'}: ${errorMessage(error)}` }
      item.state = 'failed'
      break
    }
    item.state = 'written'
    item.after_content = content
    item.after_digest = contentSha256(content)
    written.push(String(item.path))
    journal.written = [...written]
    writeJournal(storyBibleRoot, journal)
  }

  if (failed !== null) {
    journal.status = 'partial'
    journal.failed = failed
    journal.written = [...written]
    writeJournal(storyBibleRoot, journal)
    return {
      txn_id: journal.txn_id,
      status: 'partial',
      root: asPosix(root),
      written,
      failed,
      remaining: journal.files.filter(isOutstanding).map((item) => String(item.path)),
      journal: isRelativeTo(logPath, root) ? asPosix(pathRelative(root, logPath)) : String(logPath),
      writes_files: true,
      complete: false,
    }
  }

  // 所有文件写完并核验摘要之后，才把 complete 落到日志上（10.2.7）。
  journal.status = 'complete'
  journal.completed_at = utcNow()
  journal.written = [...written]
  writeJournal(storyBibleRoot, journal)
  /** @type {Array<{object_id: unknown, path: unknown}>} */
  const issueWorkItems = []
  for (const item of journal.files) {
    if (item.operation === 'write-file' && pyTruthy(item.object_id)) {
      issueWorkItems.push({ object_id: item.object_id, path: item.path })
    }
  }
  return {
    txn_id: journal.txn_id,
    status: 'complete',
    root: asPosix(root),
    written,
    failed: null,
    objects: issueWorkItems,
    journal: isRelativeTo(logPath, root) ? asPosix(pathRelative(root, logPath)) : String(logPath),
    writes_files: true,
    complete: true,
  }
}

/**
 * 完整执行：门禁 → 锁 → 准备写集 → 逐文件写入 → 事务日志。
 *
 * 副作用：持有项目写锁期间写目标文件与事务日志；锁在 `finally` 中释放。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @param {string} projectRoot - 项目根目录。
 * @param {{confirmation?: string|null, dry_run?: boolean, lock_timeout?: number}} [options] - 确认摘要、dry-run 与锁超时。
 * @returns {Record<string, unknown>} {@link executeTransaction} 的结果。
 * @throws {ExecutionError} 门禁未通过时（`issues` 保留结构化诊断）。
 */
export function applyPlan(plan, projectRoot, options = {}) {
  const confirmation = options.confirmation ?? null
  const dryRun = options.dry_run ?? false
  const lockTimeout = options.lock_timeout ?? 0
  const root = pathResolve(String(projectRoot))
  const storyBibleRoot = join(root, storyBibleDirOf(plan))
  const lock = new ProjectWriteLock(storyBibleRoot, { timeout: lockTimeout })
  lock.acquire()
  try {
    const [journal, issues] = prepareTransaction(plan, root, { confirmation })
    if (issues.length > 0) {
      throw executionError(issues)
    }
    return executeTransaction(journal, root, { dry_run: dryRun })
  } finally {
    lock.release()
  }
}

/**
 * 回滚：只回收**本事务写过且未被后续修改**的文件。
 *
 * 已经被用户改过的文件保留并报告冲突——"已尝试恢复"不能被写成"完全恢复"。
 *
 * 幂等：成功还原/删除的条目会被记为 `state: 'rolled-back'`，因此重复执行不会把
 * "自己上一次的还原"误判成外部改动（那会把已完成回滚报成 `partial`）。
 * `skipped` 的条目保持 `state: 'written'`，人工处理完可以再跑一次。
 * 副作用：写回目标文件，并把 `journal.status` / `rolled_back_at` 落回事务日志。
 * @param {Record<string, unknown>} journal - 事务日志（`state === 'written'` 的条目才会被处理）。
 * @param {string} projectRoot - 项目根目录。
 * @returns {{txn_id: unknown, status: string, restored: string[],
 *   conflicts: Array<{path: string, reason: string}>, skipped: Array<{path: string, reason: string}>,
 *   rollback_complete: boolean}} 回滚结果。
 */
export function rollbackTransaction(journal, projectRoot) {
  const root = pathResolve(String(projectRoot))
  const storyBibleRoot = join(root, String(pyTruthy(journal.story_bible_dir) ? journal.story_bible_dir : 'story-bible'))
  /** @type {string[]} */
  const restored = []
  /** @type {Array<{path: string, reason: string}>} */
  const conflicts = []
  /** @type {Array<{path: string, reason: string}>} */
  const skipped = []
  for (const item of Array.isArray(journal.files) ? journal.files : []) {
    if (item.state !== 'written') continue
    const target = join(root, String(item.path))
    const current = fileDigest(target)
    if (current !== item.after_digest) {
      conflicts.push({
        path: String(item.path),
        reason: '文件在本事务写入之后又被修改，保留现状不覆盖',
      })
      continue
    }
    const beforeContent = item.before_content
    if (item.before_digest === null || item.before_digest === undefined) {
      try {
        unlinkSync(target)
        item.state = 'rolled-back'
        restored.push(String(item.path))
        // A deletion invalidates as surely as a write: the entry must not outlive
        // the file it describes.
        invalidateProjectFile(root, String(item.path))
      } catch (error) {
        conflicts.push({ path: String(item.path), reason: `删除失败：${errorMessage(error)}` })
      }
      continue
    }
    if (beforeContent === null || beforeContent === undefined) {
      skipped.push({
        path: String(item.path),
        reason: '原文超过回滚备份上限或不可读，只能按摘要人工恢复',
      })
      continue
    }
    try {
      atomicWriteText(target, beforeContent)
      invalidateProjectFile(root, String(item.path))
    } catch (error) {
      conflicts.push({ path: String(item.path), reason: `写回失败：${errorMessage(error)}` })
      continue
    }
    if (fileDigest(target) === item.before_digest) {
      // 记下"这一条已经还原过"：不然第二次回滚会拿 before 摘要与 after 摘要比，
      // 把**自己上一次的成功还原**报成"文件在本事务写入之后又被修改"，于是
      // `rollback_complete` 变 false、退出码变 1——一次已经完成的回滚被说成没完成。
      item.state = 'rolled-back'
      restored.push(String(item.path))
    } else {
      conflicts.push({ path: String(item.path), reason: '写回后摘要与原文不一致' })
    }
  }
  /** @type {Record<string, unknown>} */
  const result = {
    txn_id: journal.txn_id ?? null,
    status: conflicts.length === 0 && skipped.length === 0 ? 'rolled-back' : 'partial',
    restored,
    conflicts,
    skipped,
    rollback_complete: conflicts.length === 0 && skipped.length === 0,
  }
  journal.status = result.status
  journal.rolled_back_at = utcNow()
  writeJournal(storyBibleRoot, journal)
  return result
}

/**
 * 读取一份事务日志。
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @param {string} txnId - 事务 ID。
 * @returns {Record<string, unknown>} 事务日志。
 * @throws {ExecutionError} `TXN_NOT_FOUND` 日志不存在；`TXN_CORRUPT` 无法解析或顶层不是对象。
 */
export function loadJournal(storyBibleRoot, txnId) {
  const path = join(journalDir(storyBibleRoot), `${txnId}.json`)
  let isFile = false
  try {
    isFile = statSync(path).isFile()
  } catch {
    isFile = false
  }
  if (!isFile) {
    throw executionError([issue('TXN_NOT_FOUND', JOURNAL_DIR, `找不到事务日志：${txnId}`)])
  }
  let payload
  try {
    payload = readJson(path)
  } catch (error) {
    throw executionError([issue('TXN_CORRUPT', JOURNAL_DIR, `事务日志无法解析：${errorMessage(error)}`)])
  }
  if (!isMapping(payload)) {
    throw executionError([issue('TXN_CORRUPT', JOURNAL_DIR, '事务日志顶层必须是对象')])
  }
  return payload
}

/**
 * 列出目录下的事务日志摘要（损坏的日志以 `status: 'corrupt'` 出现，不被静默跳过）。
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @returns {Array<Record<string, unknown>>} 按文件名（大小写不敏感）排序的摘要列表。
 */
export function listJournals(storyBibleRoot) {
  const directory = journalDir(storyBibleRoot)
  let isDir = false
  try {
    isDir = statSync(directory).isDirectory()
  } catch {
    isDir = false
  }
  if (!isDir) return []
  /** @type {Array<Record<string, unknown>>} */
  const entries = []
  const names = readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort((left, right) => compareCodePoints(left.toLowerCase(), right.toLowerCase()))
  for (const name of names) {
    const path = join(directory, name)
    let payload
    try {
      payload = readJson(path)
    } catch {
      entries.push({ txn_id: name.replace(/\.json$/, ''), status: 'corrupt', path: name })
      continue
    }
    if (isMapping(payload)) {
      entries.push({
        txn_id: pyTruthy(payload.txn_id) ? payload.txn_id : name.replace(/\.json$/, ''),
        status: payload.status ?? null,
        plan_digest: payload.plan_digest ?? null,
        created_at: payload.created_at ?? null,
        file_count: Array.isArray(payload.files) ? payload.files.length : 0,
        written_count: Array.isArray(payload.written) ? payload.written.length : 0,
      })
    }
  }
  return entries
}

/**
 * 本执行器实现的契约版本（与对象身份契约同步发布）。
 * @returns {number} 契约版本号。
 */
export function contractVersion() {
  return CONTRACT_VERSION
}
