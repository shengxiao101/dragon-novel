/**
 * Stable entity ids, per-volume rosters, and the single entry point that resolves
 * "which object is effective in this volume".
 *
 * `story_bible/identity.py` 的 ESM 移植。
 *
 * 方案（第 4.2、6.3 节）把身份的权威归属固定为三处，**各管一段、不互相顶替**：
 *
 * 1. `_meta/实体登记表.json` —— `entity_id` 与别名/旧 ID 映射的权威；
 * 2. 卡片 frontmatter 的 `entity_id` —— 受校验的**引用**，不能独立创建或改变身份；
 * 3. `_meta/分卷清单/volume-NN.json` —— 本卷采用与有效对象选择的权威。
 *
 * 三处引用不一致时**报告冲突**，不按读取顺序随便选一个：这正是"同一实体在根目录和
 * 卷目录各有一张有效卡"能长期共存的原因。
 *
 * 另一个必须分开的维度是沿革与依赖：
 *
 * - `derived_from` 表示来源沿革，**不触发**旧卷正文的运行时加载；
 * - `depends_on` 才表示当前创作所需依赖。
 *
 * 两者混用会让本卷卡依赖上一卷卡，再经依赖展开把历代状态全部带进上下文。
 *
 * @module story-bible/identity
 */

import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { ID_RE, PLACEHOLDER_RE, parseFrontmatter } from './contracts.js'
import {
  ADOPTION_STATUSES,
  CONTAINER_ONLY_TYPES,
  CONTRACT_VERSION,
  SCOPES,
  SCOPE_GLOBAL,
  SCOPE_VOLUME,
  STATE_BASIS_VALUES,
  TYPE_DIRECTORIES,
  expectedScopeFor,
  isVolumeDirName,
  normalizeVolumeToken,
  objectDirectory,
  objectPath,
  pathMatchesRouting,
  splitVolumeSuffix,
} from './object-paths.js'
import { readSourceText } from './textcache.js'
import { NovelError } from '../lib/errors.js'

/** 实体登记表的库内相对路径（`entity_id` 的权威）。 */
export const ENTITY_REGISTRY_PATH = '_meta/实体登记表.json'

/** 分卷清单目录的库内相对路径（本卷采用与有效对象选择的权威）。 */
export const VOLUME_MANIFEST_DIR = '_meta/分卷清单'

/**
 * 分卷清单里每个角色条目的采用状态：required / candidate / excluded。
 * 记录候选**不等于**正式设定依赖——candidate 不阻塞本卷其他 required 角色的准备。
 */
export const ROLE_STATES = Object.freeze(['required', 'candidate', 'excluded'])

/** 角色准备状态。 */
export const PREPARATION_STATES = Object.freeze(['ready', 'pending', 'missing'])

/**
 * 扫描对象卡时跳过的顶层目录（与其它扫描器一致：不是事实源，或不是实体卡）。
 *
 * @todo 源实现（`identity.py`）定义了本常量但没有任何读取点；此处保持同等行为——
 *   常量照抄导出，扫描逻辑不消费它。
 * @type {ReadonlySet<string>}
 */
export const SKIP_TOP_LEVEL = Object.freeze(new Set(['_meta', '_sources', '_exports']))

/**
 * 诊断里复刻 Python `repr()` 的标量/列表字面量：`None` 原样写 `None`，字符串加单引号，
 * 列表写成 `['a', 'b']`。
 *
 * 用于保持 `f"卷号无法规范化：{volume!r}"` 与 `f"…它只存在于 {other}。"` 这类文案的
 * **形状**不变（英文 `repr` 形状，中文前缀）。数值与布尔按 Python `repr` 输出
 * （`1` / `True`）；其它容器走 `JSON.stringify` 只是"可打印"的兜底——源实现只会在
 * 这些位置拿到标量、`None` 或字符串列表。
 *
 * 列表用 `, ` 分隔：源实现拼的是 `f"{other}"`，而 `str(list)` 与 `repr(list)`
 * 对字符串元素的结果相同。
 *
 * @param {unknown} value - 要渲染的值。
 * @returns {string} Python `repr` 形状的文本。
 */
function reprValue(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'string') return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return `[${value.map((item) => reprValue(item)).join(', ')}]`
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * `path.relative_to(root).as_posix()` 的最小实现：直接把前缀切掉并统一成 `/`。
 *
 * 调用点传进来的路径都由本模块自己用 `node:path` 的 `join(root, …)` 拼出，因此这里
 * 只需要"切前缀 + 统一分隔符"，不需要 `path.relative` 的盘符与 `..` 归一化；
 * 产出的形态与 Python `relative_to(...).as_posix()` 逐字符一致。
 *
 * @param {string} root - story-bible 根目录。
 * @param {string} path - 根目录下的绝对路径。
 * @returns {string} POSIX 形式的相对路径。
 */
function relativeUnder(root, path) {
  const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/'
  const prefix = root.endsWith(separator) ? root : root + separator
  return (path.startsWith(prefix) ? path.slice(prefix.length) : path).split('\\').join('/')
}

/**
 * `str(value or "").replace("\\", "/").strip("/")`。
 *
 * @param {unknown} value - 原始路径文本。
 * @returns {string} 规范化后的相对路径。
 */
function normaliseRelative(value) {
  const text = value === null || value === undefined || value === false || value === 0 || value === ''
    ? ''
    : String(value)
  return text.split('\\').join('/').replace(/^\/+|\/+$/g, '')
}

/**
 * 按 `/` 切分路径，保留空段与前导 `..`（与 Python `PurePath.parts` 在
 * `_normalise_relative` 已去掉首尾斜杠后的结果一致）。
 *
 * @param {string} text - 已规范化的相对路径。
 * @returns {string[]} 路径段。
 */
function splitPosixParts(text) {
  return text === '' ? [] : text.split('/')
}

/**
 * 递归收集 `*.md`，与 Python `Path.rglob("*.md")` 一样**不跟随**目录符号链接。
 *
 * 顺序不做保证：唯一的调用点 {@link iterObjectCards} 会按 POSIX 路径 casefold 排序。
 *
 * @param {string} base - 起始目录（绝对路径）。
 * @returns {string[]} 命中的文件的绝对路径。
 */
function collectMarkdownFiles(base) {
  /** @type {string[]} */
  const found = []
  /** @type {string[]} */
  let entries
  try {
    entries = readdirSync(base)
  } catch {
    // 读不动的目录当作"里面没有东西"，与 Python 的 rglob 在权限错误上的行为一致。
    return found
  }
  for (const entry of entries) {
    const path = join(base, entry)
    let stat
    try {
      stat = statSync(path)
    } catch {
      continue
    }
    if (stat.isDirectory()) {
      if (stat.isSymbolicLink()) continue
      found.push(...collectMarkdownFiles(path))
      continue
    }
    if (stat.isFile() && entry.toLowerCase().endsWith('.md')) found.push(path)
  }
  return found
}

/**
 * 目录项（`Path.iterdir()`），读不动时返回空列表。
 * @param {string} base - 目录绝对路径。
 * @returns {string[]} 目录项绝对路径。
 */
function listDirectory(base) {
  try {
    return readdirSync(base).map((entry) => join(base, entry))
  } catch {
    return []
  }
}

/**
 * `Path.is_dir()` / `Path.is_file()` 的安全封装（路径不存在时为 false）。
 * @param {string} path - 绝对路径。
 * @param {'dir'|'file'} kind - 期望的文件系统类型。
 * @returns {boolean} 是否匹配。
 */
function isKind(path, kind) {
  try {
    const stat = statSync(path)
    return kind === 'dir' ? stat.isDirectory() : stat.isFile()
  } catch {
    return false
  }
}

/**
 * 读一个 JSON 文件；失败时抛出 {@link NovelError}。
 *
 * 诊断里的异常类型名**固定**为 `JSONDecodeError`：源实现把 `type(exc).__name__`
 * 直接拼进 message，其取值取决于失败方式。`JSON.parse` 报的是
 * `SyntaxError`，按它拼会让"文件损坏"的诊断退化成 ECMAScript 的措辞；
 * `JSONDecodeError` 是源实现把损坏内容当成 JSON 解析失败时的取值，形状一致。
 *
 * @param {string} path - 文件绝对路径。
 * @returns {any} 解析结果。
 * @throws {NovelError} 读取或解析失败时，`code` 为 `JSONDecodeError`。
 */
function readJsonObject(path) {
  let text
  try {
    text = readSourceText(path)
  } catch {
    throw new NovelError('JSONDecodeError', `无法读取 ${path}`)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new NovelError('JSONDecodeError', '无法解析 JSON')
  }
}

/**
 * 是否为"对象"（对应 Python 的 `isinstance(value, Mapping)`，数组与 null 不算）。
 * @param {unknown} value - 待判定的值。
 * @returns {boolean} 是否为普通对象。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 是否为空字符串（Python `str.strip()` 后为空）。
 * @param {unknown} value - 待判定的值。
 * @returns {boolean} 是否为空字符串。
 */
function isEmptyString(value) {
  return typeof value !== 'string' || value.trim() === ''
}

/**
 * `is_valid_entity_id`：登记表与卡片引用共用的实体 ID 判定。
 *
 * Python 用 `ID_RE.fullmatch` + `PLACEHOLDER_RE.search`：第一个要求整串匹配
 * （schema 的 `id` pattern 自带 `^…$` 锚点，因此 JS 的 `test` 等价），第二个只要有
 * 命中就拒绝（`XX`/`示例`/`测试` 这类占位符）。
 *
 * @param {unknown} value - 待判定的实体 ID。
 * @returns {boolean} 是否为合法且非占位的实体 ID。
 */
export function isValidEntityId(value) {
  return Boolean(
    typeof value === 'string'
    && ID_RE.test(value.trim())
    && !PLACEHOLDER_RE.test(value),
  )
}

// --------------------------------------------------------------------------- #
// 实体登记表
// --------------------------------------------------------------------------- #

/**
 * 读实体登记表；返回 `[entity_id → 条目, 诊断消息]`。
 *
 * 文件缺失**不是错误**：旧库还没有这份表，此时身份引用只能按 frontmatter 解析。
 * 返回空表而不是抛错，让调用方按"没有权威映射"如实处理。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @returns {[Record<string, Record<string, any>>, string[]]} 登记表与诊断消息。
 */
export function loadEntityRegistry(storyBibleRoot) {
  const path = join(storyBibleRoot, ...ENTITY_REGISTRY_PATH.split('/'))
  if (!isKind(path, 'file')) return [{}, []]
  let payload
  try {
    payload = readJsonObject(path)
  } catch (error) {
    const name = error instanceof NovelError ? error.code : 'JSONDecodeError'
    return [{}, [`${ENTITY_REGISTRY_PATH} 无法解析：${name}；请先修复，不要凭猜测解析身份`]]
  }
  if (!isMapping(payload) || !Array.isArray(payload.entities)) {
    return [{}, [`${ENTITY_REGISTRY_PATH} 结构非法：必须包含 entities 数组`]]
  }
  /** @type {Record<string, Record<string, any>>} */
  const registry = {}
  /** @type {string[]} */
  const problems = []
  payload.entities.forEach((item, index) => {
    if (!isMapping(item) || !isValidEntityId(item.entity_id)) {
      problems.push(`${ENTITY_REGISTRY_PATH}.entities[${index}] 缺少合法的 entity_id`)
      return
    }
    const entityId = String(item.entity_id).trim()
    if (Object.hasOwn(registry, entityId)) {
      problems.push(`${ENTITY_REGISTRY_PATH} 重复登记实体：${entityId}`)
      return
    }
    registry[entityId] = { ...item }
  })
  return [registry, problems]
}

/**
 * 别名 / 旧 ID → `entity_id` 的索引（迁移靠它把旧卡映射到稳定实体）。
 *
 * 先到先得：同一别名被多个实体声明时保留**先登记**的实体（Python `setdefault`）。
 *
 * @param {Record<string, Record<string, any>>} registry - {@link loadEntityRegistry} 的登记表。
 * @returns {Record<string, string>} 别名索引。
 */
export function entityAliasIndex(registry) {
  /** @type {Record<string, string>} */
  const index = {}
  for (const [entityId, entry] of Object.entries(registry ?? {})) {
    /** @type {string[]} */
    const names = [String(entityId)]
    for (const key of ['aliases', 'legacy_ids']) {
      const values = entry?.[key]
      if (!Array.isArray(values)) continue
      for (const item of values) {
        if (typeof item === 'string' && item.trim() !== '') names.push(item.trim())
      }
    }
    for (const name of names) {
      if (!Object.hasOwn(index, name)) index[name] = entityId
    }
  }
  return index
}

// --------------------------------------------------------------------------- #
// 对象卡身份索引
// --------------------------------------------------------------------------- #

/**
 * 遍历实体卡（类型目录下的 `*.md`），产出 `[相对路径, frontmatter]` 对。
 *
 * 只走 {@link TYPE_DIRECTORIES} 登记的类型目录，并按 casefold 排序保证确定性。
 * 解析失败的文件**跳过但不隐藏**：调用方靠 {@link indexObjectCards} 的
 * `unparsed` 拿到清单，而不是被静默丢进"这个目录里没东西"。
 *
 * 读不动的文件产出 `{__unreadable__: true}`，frontmatter 解析出问题的产出
 * `{__unparsed__: true}`——这两个哨兵是源实现的原样契约。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @returns {Array<[string, Record<string, any>]>} 相对路径与 frontmatter 的列表。
 */
export function iterObjectCards(storyBibleRoot) {
  const root = storyBibleRoot
  /** @type {Array<[string, Record<string, any>]>} */
  const results = []
  // 排序是**逐类型目录**做的：源实现先排类型目录名，再在单个目录的 rglob 结果上排
  // 路径，因此 `characters/**` 整体排在 `world/**` 之前；把所有目录的命中合成一个列表
  // 再排会给出另一种顺序，而顺序是落进 `unparsed` 与报告的可见契约。
  const directories = [...new Set(Object.values(TYPE_DIRECTORIES))].sort(comparePythonStrings)
  for (const directory of directories) {
    const base = join(root, directory)
    if (!isKind(base, 'dir')) continue
    const files = collectMarkdownFiles(base)
      .map((path) => [relativeUnder(root, path), path])
      .sort((left, right) => compareCasefoldPath(left[0], right[0]))
    for (const [relative, path] of files) {
      let metadata
      let issues
      try {
        ;[metadata, issues] = parseFrontmatter(readSourceText(path))
      } catch {
        results.push([relative, { __unreadable__: true }])
        continue
      }
      if (issues.length > 0 || !isMapping(metadata)) {
        results.push([relative, { __unparsed__: true }])
        continue
      }
      results.push([relative, metadata])
    }
  }
  return results
}

/**
 * 按 Python 的 `str.__lt__` 比较两个字符串：逐码元比较，短前缀在前。
 *
 * 不用 `<` 直接比较是有意的：`Array.prototype.sort` 的默认比较是 `String(x)` 拼接
 * 语义，而 Python 排序按码点；这里显式写成三元比较，避免"排序看起来一样"的巧合。
 *
 * @param {string} left - 左侧文本。
 * @param {string} right - 右侧文本。
 * @returns {number} 负数/0/正数。
 */
function comparePythonStrings(left, right) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/**
 * 复刻 Python `sorted(..., key=lambda item: item.as_posix().casefold())`。
 *
 * 折叠文本相同时再比原文本（等价 `PurePath.__lt__` 的退化分支）。**不能**把折叠比较
 * 放到原文本比较之后：`PurePath.__lt__` 先比 `str(part)`（大小写敏感），所以
 * `characters/volume-01/broken.md` 会排在 `characters/volume-01/CHAR-A-V01.md` 之前
 * （`'b' < 'C'` 在大小写敏感比较里成立，与折叠比较结论相反）。
 *
 * @param {string} left - 左侧路径文本。
 * @param {string} right - 右侧路径文本。
 * @returns {number} 负数/0/正数。
 */
function compareCasefoldPath(left, right) {
  return comparePythonStrings(left.toLowerCase(), right.toLowerCase())
    || comparePythonStrings(left, right)
}

/**
 * 对象卡身份索引的图元键：`(entity_id, volume)` 在 Python 里是元组键，
 * JS 用 `JSON.stringify` 的数组文本当作稳定键（空串代表"未声明卷"）。
 *
 * @param {string} entityId - 实体 ID。
 * @param {string} volume - 卷号（空串表示未声明）。
 * @returns {string} Map 键。
 */
export function entityVolumeKey(entityId, volume) {
  return JSON.stringify([entityId, volume])
}

/**
 * 把图元键还原成 `[entity_id, volume]`。
 * @param {string} key - {@link entityVolumeKey} 产出的键。
 * @returns {[string, string]} 实体 ID 与卷号。
 */
function parseEntityVolumeKey(key) {
  return JSON.parse(key)
}

/**
 * @typedef {object} ObjectCard
 * @property {string} path - 相对 story-bible 的 POSIX 路径。
 * @property {string|null} id - 文件对象 ID（`CHAR-A-V01`）。
 * @property {string|null} entity_id - 稳定实体 ID（`CHAR-A`）。
 * @property {string|null} type - 对象类型。
 * @property {string|null} scope - 作用域（`global` / `volume`）。
 * @property {string|null} volume - 声明的卷号。
 * @property {string|null} status - 卡片状态。
 * @property {string|null} card_tier - 权威层级（primary / secondary）。
 * @property {string|null} adoption - 采用状态。
 * @property {string|null} state_basis - 状态依据。
 * @property {any[]} derived_from - 来源沿革（不参与运行时依赖展开）。
 * @property {string} [volume_in_path] - 路径里读出的卷目录（未声明卷时也能看出它被放在哪一卷）。
 */

/**
 * @typedef {object} CardIndex
 * @property {ObjectCard[]} cards - 解析成功的对象卡。
 * @property {string[]} unparsed - 解析失败的对象卡相对路径。
 * @property {Map<string, ObjectCard[]>} by_entity_volume - `character` 卡按
 *   `(entity_id, volume)` 分组；键由 {@link entityVolumeKey} 生成。
 */

/**
 * 建立对象卡身份索引（**只读**，不写任何文件）。
 *
 * 返回 `{cards, unparsed, by_entity_volume}`；`by_entity_volume` 的键用
 * {@link entityVolumeKey}（Python 侧是 `(entity_id, volume)` 元组），只收
 * `type == "character"` 的卡，`volume` 缺失时回退到路径里的卷目录、再回退到空串。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @returns {CardIndex} 索引。
 */
export function indexObjectCards(storyBibleRoot) {
  /** @type {ObjectCard[]} */
  const cards = []
  /** @type {string[]} */
  const unparsed = []
  /** @type {Map<string, ObjectCard[]>} */
  const byEntityVolume = new Map()
  for (const [relative, metadata] of iterObjectCards(storyBibleRoot)) {
    if (metadata.__unreadable__ || metadata.__unparsed__) {
      unparsed.push(relative)
      continue
    }
    const [scope, volume] = expectedScopeFor(metadata)
    const adoption = metadata.adoption
    const adoptionStatus = isMapping(adoption) && typeof adoption.status === 'string'
      ? adoption.status.trim()
      : null
    /** @type {ObjectCard} */
    const card = {
      path: relative,
      id: typeof metadata.id === 'string' ? metadata.id : null,
      entity_id: typeof metadata.entity_id === 'string' ? metadata.entity_id : null,
      type: typeof metadata.type === 'string' ? metadata.type : null,
      scope: scope ?? (typeof metadata.scope === 'string' ? metadata.scope : null),
      volume: volume ?? null,
      status: typeof metadata.status === 'string' ? metadata.status : null,
      card_tier: typeof metadata.card_tier === 'string' ? metadata.card_tier : null,
      adoption: adoptionStatus,
      state_basis: typeof metadata.state_basis === 'string' ? metadata.state_basis : null,
      derived_from: Array.isArray(metadata.derived_from) ? metadata.derived_from : [],
    }
    // 路径里的卷目录：**不写 volume 时也能看出它被放在哪一卷**，
    // 但"能被看出"不等于"已被声明"——路由校验仍然要求显式 volume。
    const parts = splitPosixParts(relative)
    if (parts.length >= 2 && isVolumeDirName(parts[1])) card.volume_in_path = parts[1]
    cards.push(card)
    if (card.entity_id && card.type === 'character') {
      const keyVolume = card.volume || card.volume_in_path || ''
      const key = entityVolumeKey(card.entity_id, keyVolume)
      const bucket = byEntityVolume.get(key)
      if (bucket === undefined) byEntityVolume.set(key, [card])
      else bucket.push(card)
    }
  }
  return { cards, unparsed, by_entity_volume: byEntityVolume }
}

/**
 * 本卷**有效**状态对象：非 deprecated、且采用状态不是 excluded。
 *
 * @param {ObjectCard} card - 身份索引里的一张卡。
 * @returns {boolean} 是否为有效对象。
 */
function isEffective(card) {
  if (card.status === 'deprecated') return false
  if (card.adoption === 'excluded') return false
  return true
}

/**
 * 同一 `entity_id + volume` 存在多个有效角色状态对象时的冲突清单。
 *
 * 这是 T05 的要害：冲突必须**显式报错**，不能按路径排序取首项——创作侧的激活器
 * 此前正是"遇到重复条目保留首项"，于是"读到哪张卡"取决于排序。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @returns {Array<{entity_id: string, volume: string|null, objects: Array<{id: string|null, path: string, status: string|null}>}>}
 *   冲突清单；`objects` 按路径升序排列。
 */
export function roleConflicts(storyBibleRoot) {
  const index = indexObjectCards(storyBibleRoot)
  /** @type {Array<{entity_id: string, volume: string|null, objects: Array<{id: string|null, path: string, status: string|null}>}>} */
  const conflicts = []
  const keys = [...index.by_entity_volume.keys()].sort((left, right) => {
    const [leftEntity, leftVolume] = parseEntityVolumeKey(left)
    const [rightEntity, rightVolume] = parseEntityVolumeKey(right)
    return comparePythonStrings(leftEntity, rightEntity) || comparePythonStrings(leftVolume, rightVolume)
  })
  for (const key of keys) {
    const [entityId, volume] = parseEntityVolumeKey(key)
    const cards = index.by_entity_volume.get(key) ?? []
    const effective = cards.filter(isEffective)
    if (effective.length <= 1) continue
    conflicts.push({
      entity_id: entityId,
      volume: volume || null,
      objects: effective
        .slice()
        .sort((left, right) => comparePythonStrings(String(left.path), String(right.path)))
        .map((card) => ({ id: card.id ?? null, path: card.path, status: card.status ?? null })),
    })
  }
  return conflicts
}

// --------------------------------------------------------------------------- #
// 分卷清单
// --------------------------------------------------------------------------- #

/**
 * 某卷分卷清单的绝对路径；卷号无法规范化时返回 `undefined`。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @param {unknown} volume - 卷号（任意被 {@link normalizeVolumeToken} 接受的写法）。
 * @returns {string|undefined} 清单文件路径。
 */
export function volumeManifestPath(storyBibleRoot, volume) {
  const token = normalizeVolumeToken(volume)
  if (token === undefined) return undefined
  return join(storyBibleRoot, ...VOLUME_MANIFEST_DIR.split('/'), `${token}.json`)
}

/**
 * 读分卷清单；返回 `[清单, 诊断]`。缺文件时返回 `[null, []]`。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @param {unknown} volume - 卷号。
 * @returns {[Record<string, any>|null, string[]]} 清单与诊断消息。
 */
export function loadVolumeManifest(storyBibleRoot, volume) {
  const path = volumeManifestPath(storyBibleRoot, volume)
  if (path === undefined) return [null, [`卷号无法规范化：${reprValue(volume)}`]]
  if (!isKind(path, 'file')) return [null, []]
  let payload
  try {
    payload = readJsonObject(path)
  } catch (error) {
    const name = error instanceof NovelError ? error.code : 'JSONDecodeError'
    return [null, [`${VOLUME_MANIFEST_DIR}/${basenamePosix(path)} 无法解析：${name}`]]
  }
  if (!isMapping(payload)) return [null, [`${VOLUME_MANIFEST_DIR}/${basenamePosix(path)} 顶层必须是对象`]]
  return [payload, []]
}

/**
 * 路径的最后一段（`Path.name`）。
 * @param {string} path - 任意路径文本。
 * @returns {string} 最后一段。
 */
function basenamePosix(path) {
  const parts = String(path).split(/[\\/]/)
  return parts[parts.length - 1]
}

/**
 * 构造分卷清单骨架（纯函数，不落盘）。
 *
 * 条目字段逐个从 `roles` 取值并带默认值（`type` / `card_tier` / `role_state` /
 * `adoption` / `preparation` / `illustration`），`state_basis` 缺失时回退到清单级默认。
 * `roles` 按 `entity_id` 升序排列；`unresolved` 恒为空数组（源实现预留）。
 *
 * @param {unknown} volume - 目标卷号。
 * @param {Iterable<Record<string, any>>} roles - 角色条目草稿。
 * @param {{contract_version?: number, state_basis?: string, source?: Record<string, any>|null}} [options]
 *   `contract_version` 默认 {@link CONTRACT_VERSION}；`state_basis` 默认 `"initial"`；
 *   `source` 非空时会**整体拷贝**进清单的 `source` 字段。
 * @returns {Record<string, any>} 分卷清单骨架。
 * @throws {Error} 卷号无法规范化时（源实现是无诊断码前缀的 `ValueError`，
 *   因此这里也用裸 `Error`，`message` 与源实现逐字符一致——不要给它加码前缀）。
 */
export function buildVolumeManifest(volume, roles, options = {}) {
  const token = normalizeVolumeToken(volume)
  if (token === undefined) {
    throw new Error(`卷号无法规范化：${reprValue(volume)}`)
  }
  const contractVersion = options.contract_version === undefined
    ? CONTRACT_VERSION
    : options.contract_version
  const stateBasis = options.state_basis === undefined ? 'initial' : options.state_basis
  const source = options.source
  /** @type {Array<Record<string, any>>} */
  const entries = []
  for (const role of roles) {
    entries.push({
      entity_id: role?.entity_id ?? null,
      object_id: role?.object_id ?? null,
      path: role?.path ?? null,
      type: role?.type ?? 'character',
      card_tier: role?.card_tier ?? 'primary',
      role_state: role?.role_state ?? 'required',
      adoption: role?.adoption ?? 'adopted',
      state_basis: role?.state_basis ?? stateBasis,
      source_volume: role?.source_volume ?? null,
      commit_id: role?.commit_id ?? null,
      object_digest: role?.object_digest ?? null,
      preparation: role?.preparation ?? 'pending',
      illustration: role?.illustration ?? role?.object_id ?? null,
    })
  }
  /** @type {Record<string, any>} */
  const manifest = {
    schema_version: 1,
    contract_version: contractVersion,
    volume: token,
    state_basis: stateBasis,
    roles: entries
      .slice()
      .sort((left, right) => comparePythonStrings(String(left.entity_id ?? ''), String(right.entity_id ?? ''))),
    unresolved: [],
  }
  if (source !== null && source !== undefined) manifest.source = { ...source }
  return manifest
}

/**
 * 结构校验分卷清单；返回诊断列表（`{code, path, message}`，**不带** `level`）。
 *
 * 三条独立规则：顶层必须是对象；`volume` 必须能规范化；`state_basis` / `role_state` /
 * `adoption` / `preparation` 必须落在各自枚举。角色级还有两条交叉规则：
 * 同一实体在同卷只允许一条**有效**条目（`candidate` 可以有多条），以及清单里的对象
 * 路径不能指向别的卷目录（`VOLUME_METADATA_MISMATCH`）。
 *
 * @param {unknown} payload - 待校验的清单对象。
 * @returns {Array<{code: string, path: string, message: string}>} 诊断列表。
 */
export function validateVolumeManifest(payload) {
  /** @type {Array<{code: string, path: string, message: string}>} */
  const problems = []
  const where = `${VOLUME_MANIFEST_DIR}/volume-NN.json`
  /**
   * 追加一条诊断。
   * @param {string} code - 诊断码。
   * @param {string} locator - 定位符。
   * @param {string} message - 中文说明。
   * @returns {void}
   */
  const bad = (code, locator, message) => {
    problems.push({ code, path: locator, message })
  }

  if (!isMapping(payload)) {
    bad('VOLUME_MANIFEST_INVALID', where, '分卷清单顶层必须是对象')
    return problems
  }
  const token = normalizeVolumeToken(payload.volume)
  if (token === undefined) {
    bad('VOLUME_MANIFEST_INVALID', `${where}.volume`, `缺少或非法卷号：${reprValue(payload.volume)}`)
  }
  const stateBasis = payload.state_basis
  if (stateBasis !== null && stateBasis !== undefined && !STATE_BASIS_VALUES.includes(stateBasis)) {
    bad(
      'VOLUME_MANIFEST_INVALID',
      `${where}.state_basis`,
      `state_basis 必须是 ${STATE_BASIS_VALUES.join('、')} 之一：${reprValue(stateBasis)}`,
    )
  }
  const roles = payload.roles
  if (!Array.isArray(roles)) {
    bad('VOLUME_MANIFEST_INVALID', `${where}.roles`, 'roles 必须是数组')
    return problems
  }
  /** @type {Set<string>} */
  const seenEntity = new Set()
  /** @type {Set<string>} */
  const seenObject = new Set()
  roles.forEach((role, index) => {
    const locator = `${where}.roles[${index}]`
    if (!isMapping(role)) {
      bad('VOLUME_MANIFEST_INVALID', locator, '每个角色条目必须是对象')
      return
    }
    const entityId = role.entity_id
    if (!isValidEntityId(entityId)) {
      bad('VOLUME_MANIFEST_INVALID', locator, `缺少合法的 entity_id：${reprValue(entityId)}`)
    } else if (seenEntity.has(String(entityId)) && role.role_state !== 'candidate') {
      // 同一实体在同卷只允许一条**有效**条目；candidate 可以有多条（待选）。
      bad('ROLE_SNAPSHOT_AMBIGUOUS', locator, `同一实体在本卷重复登记有效对象：${entityId}`)
    } else {
      seenEntity.add(String(entityId))
    }
    const objectId = role.object_id
    if (isEmptyString(objectId)) {
      bad('VOLUME_MANIFEST_INVALID', locator, '缺少 object_id')
    } else if (seenObject.has(objectId.trim())) {
      bad('VOLUME_MANIFEST_INVALID', locator, `object_id 重复：${objectId}`)
    } else {
      seenObject.add(objectId.trim())
    }
    const roleState = role.role_state
    if (!ROLE_STATES.includes(roleState)) {
      bad(
        'VOLUME_MANIFEST_INVALID',
        locator,
        `role_state 必须是 ${ROLE_STATES.join('、')} 之一：${reprValue(roleState)}`,
      )
    }
    const adoption = role.adoption
    if (adoption !== null && adoption !== undefined && !ADOPTION_STATUSES.includes(adoption)) {
      bad(
        'VOLUME_MANIFEST_INVALID',
        locator,
        `adoption 必须是 ${ADOPTION_STATUSES.join('、')} 之一：${reprValue(adoption)}`,
      )
    }
    const preparation = role.preparation
    if (preparation !== null && preparation !== undefined && !PREPARATION_STATES.includes(preparation)) {
      bad(
        'VOLUME_MANIFEST_INVALID',
        locator,
        `preparation 必须是 ${PREPARATION_STATES.join('、')} 之一：${reprValue(preparation)}`,
      )
    }
    // 路径与卷必须自洽：清单里的对象路径不能指向别的卷目录。
    const path = role.path
    if (typeof path === 'string' && token !== undefined) {
      const normalised = normaliseRelative(path)
      const parts = splitPosixParts(normalised)
      if (
        parts.length >= 2
        && parts[0] === 'characters'
        && isVolumeDirName(parts[1])
        && parts[1] !== token
      ) {
        bad('VOLUME_METADATA_MISMATCH', locator, `清单卷号 ${token} 与对象路径 ${path} 不一致`)
      }
    }
  })
  return problems
}

/**
 * @typedef {object} RosterIssue
 * @property {string} code - 诊断码。
 * @property {string} path - 定位符。
 * @property {string} message - 中文说明。
 * @property {string} [level] - 仅覆盖清单缺失时写入的 `warning` / `error`。
 */

/**
 * @typedef {object} VolumeRosterReport
 * @property {string|null} volume - 规范化后的卷号（无法规范化时为 `null`）。
 * @property {boolean} manifest_present - 清单文件是否存在且可读。
 * @property {ObjectCard[]} roles - 本卷有效角色对象卡。
 * @property {Array<Record<string, any>>} required - 清单里 `role_state == "required"` 的条目。
 * @property {Array<Record<string, any>>} candidates - `candidate` 条目。
 * @property {Array<Record<string, any>>} excluded - `excluded` 条目。
 * @property {Array<Record<string, any>>} conflicts - 本卷（或未声明卷）的冲突。
 * @property {Array<Record<string, any>>} missing_required - 缺卡的 required 条目。
 * @property {string[]} unparsed - 解析失败的对象卡路径。
 * @property {Array<Record<string, any>>} declared - 清单声明的角色条目（浅拷贝）。
 * @property {RosterIssue[]} issues - 诊断列表。
 * @property {boolean} ready - 是否就绪（缺卡、冲突、任一 error 都使其为 false）。
 */

/**
 * 从**文件系统实际**重新校验本卷角色就绪情况。
 *
 * `characters_ready: true` 这种自报字段不作数（方案 6.3）：这里重新枚举对象卡、
 * 核对实体唯一性、卷号一致性与 required 覆盖，缺一不可。清单缺失时只按"卷目录里
 * 是否有有效对象"给出 `warning`（有对象）或 `error`（无对象），`ready` 一律为 false。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @param {unknown} volume - 目标卷号。
 * @returns {VolumeRosterReport} 就绪报告。
 */
export function checkVolumeRoster(storyBibleRoot, volume) {
  const root = storyBibleRoot
  const token = normalizeVolumeToken(volume)
  /** @type {VolumeRosterReport} */
  const report = {
    volume: token ?? null,
    manifest_present: false,
    roles: [],
    required: [],
    candidates: [],
    excluded: [],
    conflicts: [],
    missing_required: [],
    unparsed: [],
    declared: [],
    issues: [],
    ready: false,
  }
  if (token === undefined) {
    report.issues.push({
      code: 'VOLUME_METADATA_MISMATCH',
      path: String(volume),
      message: `卷号无法规范化：${reprValue(volume)}（应形如 volume-01）`,
    })
    return report
  }

  const [manifest, loadIssues] = loadVolumeManifest(root, token)
  for (const message of loadIssues) {
    report.issues.push({ code: 'VOLUME_MANIFEST_INVALID', path: token, message })
  }
  const index = indexObjectCards(root)
  report.unparsed = [...index.unparsed]
  const inVolume = index.cards.filter((card) => (
    card.type === 'character'
    && (card.volume === token || card.volume_in_path === token)
    && isEffective(card)
  ))
  report.roles = inVolume
  for (const conflict of roleConflicts(root)) {
    if (conflict.volume === token || conflict.volume === null) report.conflicts.push(conflict)
  }
  for (const conflict of report.conflicts) {
    report.issues.push({
      code: 'ROLE_SNAPSHOT_AMBIGUOUS',
      path: conflict.objects.length > 0 ? conflict.objects[0].path : token,
      message: `实体 ${conflict.entity_id} 在 ${conflict.volume || token} 有多个有效对象：`
        + conflict.objects.map((item) => String(item.path)).join('、'),
    })
  }
  for (const relative of report.unparsed) {
    report.issues.push({
      code: 'OBJECT_CARD_UNPARSED',
      path: relative,
      message: '对象卡 frontmatter 无法解析，本卷就绪检查无法确认它的身份',
    })
  }

  if (manifest === null) {
    // 没有清单：只能按"卷目录里是否有有效对象"判断，如实标出"清单未建立"。
    report.issues.push({
      code: 'VOLUME_MANIFEST_MISSING',
      path: `${VOLUME_MANIFEST_DIR}/${token}.json`,
      message: '本卷还没有分卷清单，无法证明 required 角色已齐；'
        + '请先建立清单再进入正式交接',
      level: inVolume.length > 0 ? 'warning' : 'error',
    })
    report.ready = false
    return report
  }

  report.manifest_present = true
  for (const problem of validateVolumeManifest(manifest)) {
    report.issues.push({ ...problem, level: 'error' })
  }
  const declaredVolume = normalizeVolumeToken(manifest.volume)
  if (declaredVolume !== token) {
    report.issues.push({
      code: 'VOLUME_METADATA_MISMATCH',
      path: `${VOLUME_MANIFEST_DIR}/${token}.json`,
      message: `清单声明的卷号 ${reprValue(manifest.volume)} 与目标卷 ${token} 不一致`,
    })
  }
  /** @type {Array<Record<string, any>>} */
  const declared = []
  for (const role of Array.isArray(manifest.roles) ? manifest.roles : []) {
    if (isMapping(role)) declared.push({ ...role })
  }
  report.declared = declared
  /** @type {Map<string, ObjectCard[]>} */
  const byEntity = new Map()
  for (const card of inVolume) {
    if (card.entity_id === null || card.entity_id === undefined) continue
    const bucket = byEntity.get(card.entity_id)
    if (bucket === undefined) byEntity.set(card.entity_id, [card])
    else bucket.push(card)
  }
  for (const role of declared) {
    const state = role.role_state
    if (state === 'candidate') {
      report.candidates.push(role)
      continue
    }
    if (state === 'excluded') {
      report.excluded.push(role)
      continue
    }
    report.required.push(role)
  }
  for (const role of report.required) {
    const entityId = String(role.entity_id ?? '')
    const matches = byEntity.get(entityId) ?? []
    if (matches.length === 0) {
      report.missing_required.push(role)
      report.issues.push({
        code: 'ROLE_REQUIRED_MISSING',
        path: String(role.path ?? `characters/${token}/`),
        message: `required 角色 ${entityId} 在本卷没有有效对象卡`
          + `（期望 ${role.object_id ?? null}）`,
      })
      continue
    }
    const declaredObject = String(role.object_id ?? '')
    if (declaredObject && matches.length === 1 && String(matches[0].id ?? null) !== declaredObject) {
      report.issues.push({
        code: 'VOLUME_METADATA_MISMATCH',
        path: String(matches[0].path ?? null),
        message: `实体 ${entityId} 的本卷有效对象是 ${matches[0].id ?? null}，`
          + `但清单登记的是 ${declaredObject}`,
      })
    }
  }
  report.ready = report.missing_required.length === 0
    && report.conflicts.length === 0
    && !report.issues.some((item) => (item.level ?? 'error') === 'error')
  return report
}

/**
 * 本卷 required 但缺卡的定位符列表（供 P2/P6 的产物门槛使用，**不含**候选）。
 *
 * 取 `missing_required` 条目的 `path`（缺失时回退到 `object_id`），去重后按
 * `(casefold, 原文)` 排序。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @param {unknown} volume - 目标卷号。
 * @returns {string[]} 定位符列表。
 */
export function missingRequiredCharacters(storyBibleRoot, volume) {
  const report = checkVolumeRoster(storyBibleRoot, volume)
  const locators = report.missing_required.map((item) => String(item.path ?? item.object_id))
  return [...new Set(locators)].sort((left, right) => (
    comparePythonStrings(left.toLowerCase(), right.toLowerCase()) || comparePythonStrings(left, right)
  ))
}

/**
 * 列出库里已经存在的卷（目录名与分卷清单合并，确定性排序）。
 *
 * 排序键是 `(长度, 文本)`：`volume-01` … `volume-99` 之后才是 `volume-100`。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @returns {string[]} 卷号列表。
 */
export function discoverVolumeTokens(storyBibleRoot) {
  const root = storyBibleRoot
  /** @type {Set<string>} */
  const found = new Set()
  const directories = [
    ...[...new Set(Object.values(TYPE_DIRECTORIES))].sort(comparePythonStrings),
    'volumes',
  ]
  for (const directory of directories) {
    const base = join(root, directory)
    if (!isKind(base, 'dir')) continue
    for (const entry of listDirectory(base)) {
      if (isKind(entry, 'dir') && isVolumeDirName(basenamePosix(entry))) {
        found.add(basenamePosix(entry))
      }
    }
  }
  const manifestDir = join(root, ...VOLUME_MANIFEST_DIR.split('/'))
  if (isKind(manifestDir, 'dir')) {
    for (const entry of listDirectory(manifestDir)) {
      const name = basenamePosix(entry)
      if (!name.toLowerCase().endsWith('.json')) continue
      const token = normalizeVolumeToken(name.slice(0, name.length - '.json'.length))
      if (token !== undefined) found.add(token)
    }
  }
  return [...found].sort((left, right) => (
    left.length - right.length || comparePythonStrings(left, right)
  ))
}

/**
 * 确定导入/建卡的**目标卷**；无法唯一确定时明确失败。
 *
 * 方案 5.5 的三条：建库时目标卷明确为 `volume-01`；已有项目若有**且仅有**一个明确的
 * 当前卷，可从状态读取；多个卷存在且缺少当前卷信息时**不能**默认导入第一卷——
 * 猜一个卷号会把卡写进错卷，而错卷卡正是"读到上一卷/未来卷"的来源。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @param {unknown} [requested] - 显式请求的卷号；Python 侧默认 `None`，JS 侧再以
 *   `undefined` 作为"未指定"。
 * @returns {{ok: boolean, volume: string|null, source: string, candidates: string[], message: string}}
 *   `source` 为 `explicit` / `discovered` / `new-project` / `ambiguous`（失败时）。
 */
export function resolveTargetVolume(storyBibleRoot, requested = undefined) {
  if (requested !== undefined && requested !== null) {
    const token = normalizeVolumeToken(requested)
    if (token === undefined) {
      return {
        ok: false,
        volume: null,
        source: 'explicit',
        candidates: [],
        message: `卷号无法规范化：${reprValue(requested)}（应形如 volume-01）`,
      }
    }
    return { ok: true, volume: token, source: 'explicit', candidates: [token], message: '' }
  }
  const candidates = discoverVolumeTokens(storyBibleRoot)
  if (candidates.length === 1) {
    return { ok: true, volume: candidates[0], source: 'discovered', candidates, message: '' }
  }
  if (candidates.length === 0) {
    return { ok: true, volume: 'volume-01', source: 'new-project', candidates, message: '' }
  }
  return {
    ok: false,
    volume: null,
    source: 'ambiguous',
    candidates,
    message: `库里存在多个卷（${candidates.join('、')}），无法判断当前卷；`
      + '请显式指定 --volume，不要默认导入第一卷',
  }
}

/**
 * 本卷目录里**被解析出来**的角色对象（不依赖清单）。
 *
 * 这是"目录里有文件就算完成"的替代品：只有能解析出 frontmatter、且 `type` 是
 * `character` 的对象才算数——`placeholder.txt` 与 PNG 永远不可能满足它（T02）。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @param {unknown} volume - 目标卷号。
 * @returns {ObjectCard[]} 有效角色对象卡。
 */
export function volumeCharacterObjects(storyBibleRoot, volume) {
  const root = storyBibleRoot
  const token = normalizeVolumeToken(volume)
  if (token === undefined) return []
  const index = indexObjectCards(root)
  return index.cards.filter((card) => (
    card.type === 'character'
    && (card.volume === token || card.volume_in_path === token)
    && isEffective(card)
  ))
}

/**
 * `characters/` **根目录**下的角色正文卡（新协议下不允许存在）。
 *
 * 解析失败的文件**静默跳过**（源实现如此）：本函数只做盘点，不做诊断，解析问题由
 * {@link indexObjectCards} 的 `unparsed` 负责报出。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @returns {string[]} 违规卡片的相对 POSIX 路径（按 casefold 排序）。
 */
export function rootCharacterCards(storyBibleRoot) {
  const root = join(storyBibleRoot, 'characters')
  if (!isKind(root, 'dir')) return []
  /** @type {string[]} */
  const offenders = []
  const files = listDirectory(root)
    .filter((path) => isKind(path, 'file') && basenamePosix(path).toLowerCase().endsWith('.md'))
    .map((path) => [path, relativeUnder(storyBibleRoot, path)])
    .sort((left, right) => compareCasefoldPath(left[1], right[1]))
  for (const [path, relative] of files) {
    let metadata
    let issues
    try {
      ;[metadata, issues] = parseFrontmatter(readSourceText(path))
    } catch {
      continue
    }
    if (issues.length > 0 || !isMapping(metadata)) continue
    if (!CONTAINER_ONLY_TYPES.has(String(metadata.type ?? '').trim())) continue
    offenders.push(relative)
  }
  return offenders
}

/**
 * 把稳定实体引用解析成**本卷唯一有效对象**；重复/缺失都显式失败。
 *
 * 返回 `{ok, code, object_id, path, candidates, message, requested, entity_id}`。
 *
 * 这是 T33/T35/T41 的实现基础：显式传入旧卷 snapshot ID、或只在别卷存在的对象，
 * 都必须报作用域错误——**正式写作不得回退到根目录旧卡或上一卷卡**。
 *
 * 传进来的标识符可能是稳定实体（`CHAR-A`），也可能是**别卷对象 ID**（`CHAR-A-V01`）。
 * 后者先剥掉卷后缀再解析，并在结果里如实记下 `requested`，这样"用户传了旧卷 ID"
 * 会得到"该实体在本卷没有对象卡"的明确诊断，而不是被当成一个不存在的实体。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @param {string} entityId - 实体引用（稳定实体 ID 或对象 ID）。
 * @param {unknown} volume - 目标卷号。
 * @returns {{ok: boolean, code: string|null, object_id: string|null, path: string|null,
 *   candidates: Array<{id: string|null, path: string, volume: string|null}>,
 *   message: string, requested?: string, entity_id?: string}} 解析结果。
 *   失败码：`SCOPE_INVALID`、`ROLE_REQUIRED_MISSING`、`ROLE_SNAPSHOT_AMBIGUOUS`。
 */
export function resolveEntityVolumeObject(storyBibleRoot, entityId, volume) {
  const token = normalizeVolumeToken(volume)
  const root = storyBibleRoot
  /** @type {{ok: boolean, code: string|null, object_id: string|null, path: string|null, candidates: Array<{id: string|null, path: string, volume: string|null}>, message: string, requested?: string, entity_id?: string}} */
  const result = {
    ok: false,
    code: null,
    object_id: null,
    path: null,
    candidates: [],
    message: '',
  }
  if (token === undefined) {
    return { ...result, code: 'SCOPE_INVALID', message: `卷号无法规范化：${reprValue(volume)}` }
  }
  if (typeof entityId !== 'string' || entityId.trim() === '') {
    return { ...result, code: 'SCOPE_INVALID', message: '实体引用必须是非空字符串' }
  }
  const requested = entityId.trim()
  const [baseEntity, suffixVolume] = splitVolumeSuffix(requested)
  let resolvedEntity = requested
  if (suffixVolume !== undefined && suffixVolume !== token) {
    // 旧卷对象 ID：按稳定实体继续解析，但把原始请求留在结果里供诊断使用。
    resolvedEntity = baseEntity
  }
  result.requested = requested
  result.entity_id = resolvedEntity
  const index = indexObjectCards(root)
  const matches = index.cards.filter(
    (card) => card.type === 'character' && card.entity_id === resolvedEntity.trim(),
  )
  let inScope = matches.filter((card) => card.volume === token)
  if (inScope.length === 0) inScope = matches.filter((card) => card.volume_in_path === token)
  result.candidates = matches.map((card) => ({
    id: card.id ?? null,
    path: card.path,
    volume: card.volume ?? null,
  }))
  if (matches.length === 0) {
    return { ...result, code: 'ROLE_REQUIRED_MISSING', message: `实体 ${resolvedEntity} 没有任何对象卡` }
  }
  if (inScope.length === 0) {
    const other = [...new Set(matches.map((card) => String(card.volume ?? '（无卷声明）')))].sort(comparePythonStrings)
    return {
      ...result,
      code: 'SCOPE_INVALID',
      message: `实体 ${resolvedEntity} 在 ${token} 没有对象卡；它只存在于 ${reprValue(other)}。`
        + '正式写作不得回退到根目录旧卡或上一卷卡',
    }
  }
  const effective = inScope.filter(isEffective)
  if (effective.length > 1) {
    return {
      ...result,
      code: 'ROLE_SNAPSHOT_AMBIGUOUS',
      message: `实体 ${resolvedEntity} 在 ${token} 有多个有效对象：`
        + effective.map((card) => String(card.path)).join('、'),
    }
  }
  if (effective.length === 0) {
    return {
      ...result,
      code: 'ROLE_REQUIRED_MISSING',
      message: `实体 ${resolvedEntity} 在 ${token} 的对象卡全部处于 excluded/deprecated`,
    }
  }
  const card = effective[0]
  return {
    ok: true,
    code: null,
    object_id: card.id ?? null,
    path: card.path,
    candidates: result.candidates,
    message: '',
    requested: result.requested,
    entity_id: result.entity_id,
  }
}

/**
 * 路径与类型/作用域/卷路由不一致的对象清单（**只读**）。
 *
 * 只报告 `path_matches_routing` 明确检查过（`checked`）且判为不一致的对象；
 * 路由不管的对象（账本、章节卡、未登记类型）不进入清单。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @returns {Array<{path: string, expected: string, actual: string, reason: string}>} 不一致清单。
 */
export function directoryMismatches(storyBibleRoot) {
  const root = storyBibleRoot
  /** @type {Array<{path: string, expected: string, actual: string, reason: string}>} */
  const problems = []
  for (const [relative, metadata] of iterObjectCards(root)) {
    if (metadata.__unreadable__ || metadata.__unparsed__) continue
    const verdict = pathMatchesRouting(relative, metadata)
    if (!verdict.checked || verdict.ok) continue
    problems.push({
      path: relative,
      expected: String(verdict.expected ?? ''),
      actual: String(verdict.actual ?? ''),
      reason: String(verdict.reason),
    })
  }
  return problems
}

/**
 * @typedef {object} RoutingPreview
 * @property {unknown} type - 对象类型（原样回传）。
 * @property {unknown} scope - 生效作用域；非法值退回 `volume`。
 * @property {string|null} volume - 规范化后的卷号。
 * @property {string|null} directory - 目标目录；不可路由时 `null`（对应 Python 的 `None`）。
 * @property {string|null} path - 目标正文卡路径；不可路由时 `null`。
 * @property {boolean} valid - 路径是否可路由。
 * @property {boolean} global_allowed - 是否按 global 作用域预览。
 */

/**
 * 给草案/计划用的路由预览（只读，不落盘）：让作者**看到**实际路径再确认。
 *
 * 计划里写"upsert 到 characters/"是问题的起点——作者确认的应该是具体文件。
 *
 * `scope` 只用于**回显**（非法值退回 `volume`）：传给路由的仍是调用方原样的
 * `scope`，因此 `scope: 'globl'` 会如实得到"不可路由"（`valid: false`、`path: null`），
 * 而不是先被回显修正再算出一个看似合法的路径——源实现就是这样。
 *
 * @param {unknown} objectType - 对象类型。
 * @param {{scope?: unknown, volume?: unknown, objectId?: unknown}} options - 作用域、卷号、对象 ID。
 * @returns {RoutingPreview} 路由预览。
 */
export function routingPreview(objectType, options = {}) {
  const directory = objectDirectory(objectType, { scope: options.scope, volume: options.volume })
  const path = objectPath(objectType, {
    scope: options.scope,
    volume: options.volume,
    objectId: options.objectId,
  })
  return {
    type: objectType,
    scope: SCOPES.includes(options.scope) ? options.scope : SCOPE_VOLUME,
    volume: normalizeVolumeToken(options.volume) ?? null,
    directory: directory ?? null,
    path: path ?? null,
    valid: path !== undefined,
    global_allowed: options.scope === SCOPE_GLOBAL,
  }
}
