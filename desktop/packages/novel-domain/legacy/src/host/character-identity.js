/**
 * 显示名 → 角色记录 → **头像键**的映射（审计 B-01）。
 *
 * ## 它修的是什么
 *
 * 酒馆世界书的 `characterFilter.names` 存的是**头像文件名基名**，不是显示名：
 * 编辑器写入时用的是 `getCharaFilename()`（`world-info.js:1411`），扫描时比的也是它
 * （`world-info.js:4705`）；而 `getCharaFilename()` 取的是
 * `context.characters[chid].avatar` 去掉扩展名（`public/scripts/utils.js:1343-1348`）。
 *
 * 插件此前**没有任何地方**产出这个值：章节设计里只有 `pov`（一段散文式的视角描述），
 * 于是激活器只能拿显示名去比。两个字符串对同一个角色并不相等，结果是本该命中的条目
 * 被静默判成 `character_filtered` —— 一份在酒馆里好好的世界书，在这里条目凭空消失。
 *
 * 本模块把这条链路补齐，并**只做一件事**：把「作者写下的身份」翻译成
 * `characterKey`（头像基名）。它不激活任何东西，也不读世界书。
 *
 * ## 头像键从哪里来（优先级从高到低）
 *
 * | 来源 | 值 | `avatarKeySource` |
 * |---|---|---|
 * | 调用方显式给出 | 原样使用 | `explicit` |
 * | 角色卡 frontmatter 的 `avatar` / `avatar_key` / `tavern_avatar` | 去掉扩展名 | `frontmatter_avatar` |
 * | 角色卡的**酒馆来源文件名**（导入标记里的 `source_file`） | 去掉扩展名 | `source_file` |
 * | 角色卡文件名本身 | 去掉扩展名 | `card_file` |
 *
 * 后两者是**派生**值：项目里没有「头像文件」这个概念，酒馆卡导入时带的源文件名是离它
 * 最近的东西（PNG 卡的头像名就是卡片文件名去掉扩展名）。派生的键会被标出来
 * （`derived: true`），调用方据此可以决定要不要降级报告 —— 它不等于作者确认过的头像键。
 *
 * ## 同名角色**不允许静默挑选**
 *
 * 两个不同的头像键对上同一个显示名时，本模块返回
 * `CHARACTER_KEY_AMBIGUOUS` 与候选清单，**不猜**。猜错的后果不是一条提示，而是把
 * 另一个角色的世界书条目注进这一章 —— 静默、且只在正文里看得出来。
 * 同名但头像键相同的多条记录（同一个角色的不同卷）**不算歧义**：它们是同一个身份。
 *
 * @module host/character-identity
 */

import { getSetting, listCharacters } from './project-service.js'
// 导入台账的解析**复用**人物卡渲染器里的那一份，不在这里再写一个正则：台账格式是
// 两个模块之间的契约，第二份解析器分叉之后，"这张卡从哪个酒馆文件来"就会有两答案。
import { readImportProvenance } from '../story-bible/character-cards-render.js'

/**
 * 本模块报出的稳定码。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const CHARACTER_IDENTITY_CODES = Object.freeze({
  /** 缺少作品根目录。 */
  ROOT_REQUIRED: 'CHARACTER_IDENTITY_ROOT_REQUIRED',
  /** 一个显示名对上多个不同的头像键 —— 必须由作者选定，不能猜。 */
  AMBIGUOUS: 'CHARACTER_KEY_AMBIGUOUS',
  /** 给了查询条件，但作品里没有对得上的角色记录。 */
  NOT_FOUND: 'CHARACTER_KEY_NOT_FOUND',
  /** 既没有显式头像键，也没有可解析的显示名/角色 id。 */
  UNRESOLVED: 'CHARACTER_KEY_UNRESOLVED',
})

/** 头像键的来源标记。 */
export const AVATAR_KEY_SOURCES = Object.freeze({
  /** 调用方显式提供。 */
  EXPLICIT: 'explicit',
  /** 角色卡 frontmatter 的 `avatar` / `avatar_key` / `tavern_avatar`。 */
  FRONTMATTER_AVATAR: 'frontmatter_avatar',
  /** 角色卡的酒馆来源文件名（导入标记的 `source_file`）。 */
  SOURCE_FILE: 'source_file',
  /** 角色卡文件名本身。 */
  CARD_FILE: 'card_file',
})

/** 角色卡 frontmatter 里可能承载头像文件名的键，按优先级排列。 */
const AVATAR_FRONTMATTER_KEYS = Object.freeze(['avatar', 'avatar_key', 'tavern_avatar', 'avatarKey'])

/** 角色卡 frontmatter 里可能承载标签的键。 */
const TAG_FRONTMATTER_KEYS = Object.freeze(['tags', 'tavern_tags', 'tavernTags'])

/**
 * 头像文件名 → 头像键（去掉扩展名），等价于酒馆的 `getCharaFilename()`。
 *
 * 源码是 `fileName?.replace(/\.[^/.]+$/, '') ?? null`（`public/scripts/utils.js:1347`）：
 * 只剥**最后一段**扩展名，且只有当最后一个 `.` 出现在最后一个路径分隔符之后才剥。
 * 逐字复刻，不额外 trim —— `alice.png` → `alice`，`a.b/c` → `a.b/c`。
 *
 * @param {unknown} fileName - 头像 / 卡片文件名。
 * @returns {string} 头像键；入参不是非空字符串时返回空串。
 */
export function avatarKeyOf(fileName) {
  if (typeof fileName !== 'string' || fileName === '') return ''
  const stripped = fileName.replace(/\.[^/.]+$/, '')
  return stripped === undefined || stripped === null ? '' : String(stripped)
}

/**
 * 取一个 frontmatter 值里的第一个非空字符串。
 *
 * @param {Record<string, unknown>} frontmatter - 角色卡 frontmatter。
 * @param {readonly string[]} keys - 候选键名。
 * @returns {string} 取值；都取不到时返回空串。
 */
function firstTextOf(frontmatter, keys) {
  for (const key of keys) {
    const value = frontmatter?.[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

/**
 * 把 frontmatter 的标签字段归一成字符串数组。
 *
 * 只认**标量字符串**与**真正的数组**：项目自己的 frontmatter 解析器会丢掉内联数组
 * （`tags: [甲]`）与块列表（`tags:\n  - 甲`），两者在本模块看到的已经是"没有这个键"，
 * 这里无从恢复 —— 那是解析层的取舍，不是本模块的遗漏。
 *
 * 字符串按 `,` / `，` / `、` 切分。**不猜**别的形状（对象、数字数组一律丢弃）：标签过滤
 * 宁可漏判也不要误判，误判会让一条本该注入的条目消失。
 *
 * @param {Record<string, unknown>} frontmatter - 角色卡 frontmatter。
 * @returns {string[]} 标签数组（可能为空）。
 */
function tagsOf(frontmatter) {
  for (const key of TAG_FRONTMATTER_KEYS) {
    const value = frontmatter?.[key]
    if (Array.isArray(value)) {
      return value
        .map((item) => (typeof item === 'string' ? item.trim() : ''))
        .filter((item) => item !== '')
    }
    if (typeof value === 'string' && value.trim() !== '') {
      return value.split(/[,，、]/u).map((item) => item.trim()).filter((item) => item !== '')
    }
  }
  return []
}

/**
 * 从角色卡的导入标记里读**酒馆来源文件名**。
 *
 * 导入标记由 `character-cards-render.js` 的 `importMarker(sourceFile, digest)` 写入卡片，
 * 是「这张卡从哪个酒馆文件来」的唯一持久记录；这里直接调用同一模块的
 * `readImportProvenance`，不另写一个正则。读不到就返回空串 —— 那是自建卡，不是错误。
 *
 * @param {string} text - 卡片全文。
 * @returns {string} 来源文件名；读不到时为空串。
 */
function tavernSourceFileOf(text) {
  if (typeof text !== 'string' || text === '') return ''
  const provenance = readImportProvenance(text)
  if (provenance === null || typeof provenance.source_file !== 'string') return ''
  const source = provenance.source_file.trim()
  // 渲染器在「内存卡」时把占位符 `（内存）` 写进台账。那不是一个文件名，拿它去派生头像键
  // 会造出一个谁也不认识的键（并且恰好对不上任何 `characterFilter.names`）。
  if (source === '' || source === '（内存）') return ''
  return source
}

/**
 * 加载作品的角色身份索引。
 *
 * 每个角色记录产出一条
 * `{characterId, entityId, name, avatarKey, avatarKeySource, derived, tags, volume, sourcePath}`。
 *
 * **读不到卡片正文不是致命错误**：身份索引仍然列出这个角色，只是没有头像键与标签。
 * 把「读不到」当成「没有这个角色」会让作者在一个只读文件上得到「角色不存在」这种
 * 完全错误的方向。
 *
 * @param {string} root - 作品根目录。
 * @param {{volume?: string}} [options] - 只索引某一卷（缺省索引全部）。
 * @returns {{ok: boolean, code: string, reason: string, entries: object[]}} 索引结果。
 */
export function loadCharacterIdentityIndex(root, options = {}) {
  if (typeof root !== 'string' || root === '') {
    return { ok: false, code: CHARACTER_IDENTITY_CODES.ROOT_REQUIRED, reason: '缺少作品根目录', entries: [] }
  }
  const volume = typeof options.volume === 'string' && options.volume !== '' ? options.volume : undefined
  let roster = []
  try {
    roster = listCharacters(root, volume)
  } catch (error) {
    return {
      ok: false,
      code: 'CHARACTER_IDENTITY_INDEX_FAILED',
      reason: `无法列出角色：${String(error?.message ?? error)}`,
      entries: [],
    }
  }

  const entries = []
  for (const record of roster) {
    const sourcePath = typeof record?.sourcePath === 'string' ? record.sourcePath : ''
    let frontmatter = {}
    let text = ''
    if (sourcePath !== '') {
      const read = getSetting(root, sourcePath)
      if (read.ok === true) {
        frontmatter = read.object.frontmatter ?? {}
        text = read.object.text ?? ''
      }
    }
    const cardFile = sourcePath === '' ? '' : sourcePath.split('/').pop()
    const declaredAvatar = firstTextOf(frontmatter, AVATAR_FRONTMATTER_KEYS)
    const sourceFile = tavernSourceFileOf(text)
    let avatarKey = ''
    let avatarKeySource = ''
    if (declaredAvatar !== '') {
      avatarKey = avatarKeyOf(declaredAvatar)
      avatarKeySource = AVATAR_KEY_SOURCES.FRONTMATTER_AVATAR
    } else if (sourceFile !== '') {
      avatarKey = avatarKeyOf(sourceFile)
      avatarKeySource = AVATAR_KEY_SOURCES.SOURCE_FILE
    } else if (cardFile !== '') {
      avatarKey = avatarKeyOf(cardFile)
      avatarKeySource = AVATAR_KEY_SOURCES.CARD_FILE
    }
    entries.push({
      characterId: String(record?.id ?? ''),
      entityId: record?.entityId === null || record?.entityId === undefined ? '' : String(record.entityId),
      name: String(record?.name ?? ''),
      volume: record?.volume === null || record?.volume === undefined ? null : String(record.volume),
      sourcePath,
      sourceFile,
      avatarKey,
      avatarKeySource,
      // 派生的键不等于作者确认过的头像键：调用方据此决定要不要降级报告。
      derived: avatarKeySource === AVATAR_KEY_SOURCES.SOURCE_FILE
        || avatarKeySource === AVATAR_KEY_SOURCES.CARD_FILE,
      tags: tagsOf(frontmatter),
    })
  }
  return { ok: true, code: '', reason: '', entries }
}

/**
 * 在一个索引里按显示名 / 角色 id / 实体 id / 头像键找记录。
 *
 * @param {object[]} entries - {@link loadCharacterIdentityIndex} 的条目。
 * @param {string} needle - 查询值。
 * @returns {object[]} 命中的记录（保持索引顺序）。
 */
function findRecords(entries, needle) {
  if (needle === '') return []
  return entries.filter((entry) => (
    entry.name === needle
    || entry.characterId === needle
    || (entry.entityId !== '' && entry.entityId === needle)
    || (entry.avatarKey !== '' && entry.avatarKey === needle)
  ))
}

/**
 * 解析一次生成的角色身份：显示名 → 角色记录 → 头像键。
 *
 * 解析顺序（每一档都有明确的失败码，没有"猜一个"的分支）：
 *
 * 1. `key` 显式给出 → 直接用，`source: 'explicit'`；
 * 2. `id` 给出 → 按角色 id / 实体 id 找记录，取其头像键；
 * 3. `name` 给出 → 按显示名（也接受角色 id / 实体 id / 头像键本身）找记录；
 *    命中多条且**头像键不止一个**时返回 {@link CHARACTER_IDENTITY_CODES.AMBIGUOUS}；
 * 4. 都没有 → {@link CHARACTER_IDENTITY_CODES.UNRESOLVED}。
 *
 * 失败时**仍然返回 `characterName`**：调用方需要它来做降级比对，而且"我们知道你是谁、
 * 只是不知道你的头像键"和"我们不知道你是谁"是两件不同的事。
 *
 * @param {string} root - 作品根目录。
 * @param {{key?: unknown, name?: unknown, id?: unknown, volume?: string}} [query] - 查询条件。
 * @param {{index?: object[]}} [options] - 复用一份已加载的索引（避免重复读盘）。
 * @returns {{ok: boolean, code: string, reason: string, characterKey: string, characterName: string, characterId: string, avatarKeySource: string, derived: boolean, tags: string[], source: string, candidates: object[]}} 解析结果。
 */
export function resolveCharacterIdentity(root, query = {}, options = {}) {
  const explicitKey = typeof query?.key === 'string' && query.key.trim() !== '' ? query.key.trim() : ''
  const displayName = typeof query?.name === 'string' && query.name.trim() !== '' ? query.name.trim() : ''
  const requestedId = typeof query?.id === 'string' && query.id.trim() !== '' ? query.id.trim() : ''

  if (explicitKey !== '') {
    // 显式值**优先于一切**：作者写下的头像键不需要我们再去推断，也不该被推断覆盖。
    let tags = []
    if (Array.isArray(options.index) && displayName !== '') {
      const records = findRecords(options.index, displayName)
      if (records.length > 0) tags = records[0].tags
    }
    return {
      ok: true,
      code: '',
      reason: '',
      characterKey: explicitKey,
      characterName: displayName,
      characterId: '',
      avatarKeySource: AVATAR_KEY_SOURCES.EXPLICIT,
      derived: false,
      tags,
      source: AVATAR_KEY_SOURCES.EXPLICIT,
      candidates: [],
    }
  }

  const index = Array.isArray(options.index)
    ? { ok: true, code: '', reason: '', entries: options.index }
    : loadCharacterIdentityIndex(root, {
      ...(typeof query?.volume === 'string' && query.volume !== '' ? { volume: query.volume } : {}),
    })
  if (index.ok !== true) {
    return {
      ok: false,
      code: index.code,
      reason: index.reason,
      characterKey: '',
      characterName: displayName,
      characterId: '',
      avatarKeySource: '',
      derived: false,
      tags: [],
      source: '',
      candidates: [],
    }
  }

  const needle = requestedId !== '' ? requestedId : displayName
  if (needle === '') {
    return {
      ok: false,
      code: CHARACTER_IDENTITY_CODES.UNRESOLVED,
      reason: '既没有显式头像键，也没有可解析的显示名或角色 id',
      characterKey: '',
      characterName: '',
      characterId: '',
      avatarKeySource: '',
      derived: false,
      tags: [],
      source: '',
      candidates: [],
    }
  }

  const records = findRecords(index.entries, needle)
  if (records.length === 0) {
    return {
      ok: false,
      code: CHARACTER_IDENTITY_CODES.NOT_FOUND,
      reason: `作品里没有对得上「${needle}」的角色记录`,
      characterKey: '',
      characterName: displayName !== '' ? displayName : needle,
      characterId: '',
      avatarKeySource: '',
      derived: false,
      tags: [],
      source: '',
      candidates: [],
    }
  }

  // **按头像键去重**：同一个角色的多条卷记录是同一个身份，不是歧义。
  const byAvatarKey = new Map()
  for (const record of records) {
    if (record.avatarKey === '') continue
    if (!byAvatarKey.has(record.avatarKey)) byAvatarKey.set(record.avatarKey, record)
  }
  if (byAvatarKey.size > 1) {
    const candidates = [...byAvatarKey.values()].map((record) => ({
      characterId: record.characterId,
      entityId: record.entityId,
      name: record.name,
      avatarKey: record.avatarKey,
      avatarKeySource: record.avatarKeySource,
      sourcePath: record.sourcePath,
    }))
    return {
      ok: false,
      code: CHARACTER_IDENTITY_CODES.AMBIGUOUS,
      reason: `「${needle}」对上 ${candidates.length} 个不同的头像键（${candidates.map((item) => item.avatarKey).join('、')}）：请显式指定 characterKey，不要由工具替你挑一个`,
      characterKey: '',
      characterName: displayName !== '' ? displayName : records[0].name,
      characterId: '',
      avatarKeySource: '',
      derived: false,
      tags: [],
      source: '',
      candidates,
    }
  }

  const chosen = byAvatarKey.size === 1 ? [...byAvatarKey.values()][0] : records[0]
  if (chosen.avatarKey === '') {
    return {
      ok: false,
      code: CHARACTER_IDENTITY_CODES.NOT_FOUND,
      reason: `角色「${chosen.name || needle}」没有可用的头像键（卡片里既没有 avatar 字段，也没有可派生的文件名）`,
      characterKey: '',
      characterName: displayName !== '' ? displayName : chosen.name,
      characterId: chosen.characterId,
      avatarKeySource: '',
      derived: false,
      tags: chosen.tags,
      source: '',
      candidates: [],
    }
  }

  return {
    ok: true,
    code: '',
    reason: '',
    characterKey: chosen.avatarKey,
    characterName: displayName !== '' ? displayName : chosen.name,
    characterId: chosen.characterId,
    avatarKeySource: chosen.avatarKeySource,
    derived: chosen.derived === true,
    tags: chosen.tags,
    source: chosen.avatarKeySource,
    candidates: [],
  }
}

/**
 * 把一个解析结果折叠成写进快照与生成记录的**身份描述符**。
 *
 * 只收录可重新观测的标识：键、显示名、角色 id、来源与"是否派生"。`ok` 也在里面 ——
 * 「解析失败」本身就是一次身份，把它折叠成 `null` 会让"没有角色过滤"与"角色没认出来"
 * 变成同一个摘要，而这两件事对作者的意义完全相反。
 *
 * @param {object|null|undefined} resolution - {@link resolveCharacterIdentity} 的结果。
 * @returns {object|null} 描述符；没有解析结果时返回 `null`。
 */
export function characterIdentityDescriptor(resolution) {
  if (resolution === null || resolution === undefined || typeof resolution !== 'object') return null
  return {
    ok: resolution.ok === true,
    code: String(resolution.code ?? ''),
    characterKey: String(resolution.characterKey ?? ''),
    characterName: String(resolution.characterName ?? ''),
    characterId: String(resolution.characterId ?? ''),
    avatarKeySource: String(resolution.avatarKeySource ?? ''),
    derived: resolution.derived === true,
  }
}

/**
 * 把一次身份解析折叠成**编译快照**用的描述符。
 *
 * 与 {@link characterIdentityDescriptor} 是两个东西，不要合并：那一个描述"解析本身"
 * （成功/歧义/未找到），写进生成记录；这一个描述"这一轮拿什么去比对"，进的是
 * `snapshotHashOf`。**字段集固定**且只有**输入**——命中条数之类的**结果**字段一旦进哈希，
 * 同一份配置每次预览都会得到不同的摘要。
 *
 * 预览侧与发送侧**必须调用同一个函数**：两份实现一旦分叉，每一次发送都会被自己的快照
 * 检查拒绝，那会让整个机制看起来"永远在报配置被改动"。
 *
 * @param {object|null|undefined} identity - {@link resolveGenerationCharacterIdentity} 的结果。
 * @returns {object|null} 描述符；没有身份时 `null`。
 */
export function characterFilterSnapshotDescriptor(identity) {
  if (identity === null || identity === undefined || typeof identity !== 'object') return null
  const resolution = identity.resolution !== null && typeof identity.resolution === 'object' ? identity.resolution : {}
  const characterKey = String(identity.characterKey ?? '')
  const characterName = String(identity.characterName ?? '')
  return {
    characterKey,
    characterName,
    mode: characterKey !== '' ? 'avatar_key' : (characterName !== '' ? 'display_name' : 'none'),
    degraded: characterKey === '',
    resolutionCode: String(resolution.code ?? ''),
    characterId: String(resolution.characterId ?? ''),
    avatarKeySource: String(resolution.avatarKeySource ?? ''),
  }
}