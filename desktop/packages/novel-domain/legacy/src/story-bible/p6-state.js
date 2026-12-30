/**
 * P6 卷纲状态机的单一契约。
 *
 * 本模块只放**常量表与编号函数**，不放编排逻辑：P6a–P6d 的字段清单、驱动轴、
 * 类型画像与四轮精修在这里定义一次，草案生成、变更计划、审计都从这里取，
 * 避免各处分叉。
 *
 * @module story-bible/p6-state
 */

/** P6 子阶段的固定顺序。 */
export const SEQUENCE = Object.freeze(['P6a', 'P6b', 'P6c', 'P6d'])

/**
 * 每个子阶段确认后必须存在的产物路径模板（`{volume}` 由调用方替换）。
 * @type {Record<string, readonly string[]>}
 */
export const PHASE_ARTIFACTS = Object.freeze({
  P6a: Object.freeze(['characters/{volume}/', 'volumes/{volume}/卷纲.md']),
  P6b: Object.freeze(['volumes/{volume}/卷纲.md']),
  P6c: Object.freeze([
    'volumes/{volume}/阶段节拍.md',
    'volumes/{volume}/单元/',
    'volumes/{volume}/章节/',
  ]),
  P6d: Object.freeze(['_meta/建库进度.json', '_meta/卷纲生成记录/']),
})

/** 角色状态卡必须填的四个字段（分卷角色卡正文）。 */
export const ROLE_STATE_FIELDS = Object.freeze([
  '角色状态卡',
  '角色当前目标',
  '角色当前关系',
  '角色资源与代价',
])

/**
 * 各子阶段的门禁字段（确认该阶段前必须有内容的字段）。
 * @type {Record<string, readonly string[]>}
 */
export const GATE_FIELDS = Object.freeze({
  P6a: Object.freeze(['卷级承诺', '卷起点状态', '阶段目标', '主线覆盖', '承接的读者承诺 / 谜团']),
  P6b: Object.freeze(['中段转折', '卷末高潮', '升级与代价', '冲突升级', '兑现后的新债务', '下一卷钩子']),
  P6c: Object.freeze([
    'episode_id',
    '开场钩子',
    '局部目标与阻力',
    '转折与新信息',
    '结果与代价',
    '持久状态变化',
    '事件回报',
    '前置依赖',
    '主线接口与下一钩子',
  ]),
  P6d: Object.freeze([]),
})

/** 章节卡的完整字段清单（顺序即审阅顺序）。 */
export const CHAPTER_FIELDS = Object.freeze([
  'chapter_id',
  'parent_unit_id',
  '前置章节',
  '开篇扰动',
  '即时目标',
  '对手动作',
  '压力升级',
  '主角选择',
  '信息回报',
  '关系回报',
  '结果与代价',
  '持久状态变化',
  '章末钩子',
  '因果承接',
])

/** 八条驱动轴；类型画像只能引用这里的轴。 */
export const DRIVER_AXES = Object.freeze([
  '生存资源',
  '目标进度',
  '对手博弈',
  '信息揭示',
  '关系回报',
  '地图/系统换挡',
  '不可逆代价',
  '卷末新债务',
])

/**
 * 类型画像：每种流派的三个主驱动轴。
 * @type {Record<string, readonly string[]>}
 */
export const TYPE_PROFILES = Object.freeze({
  稳健成长流: Object.freeze(['目标进度', '生存资源', '不可逆代价']),
  热血升级流: Object.freeze(['目标进度', '对手博弈', '关系回报']),
  智斗生存流: Object.freeze(['生存资源', '对手博弈', '不可逆代价']),
  悬疑序列流: Object.freeze(['信息揭示', '地图/系统换挡', '卷末新债务']),
  都市关系流: Object.freeze(['关系回报', '目标进度', '信息揭示']),
})

/**
 * P6b 的四轮精修：`[轮次, 焦点, 字段元组]`。
 * @type {readonly (readonly [number, string, readonly string[]])[]}
 */
export const REFINEMENT_ROUNDS = Object.freeze([
  Object.freeze([1, '状态弧', Object.freeze(['卷起点状态', '阶段目标', '失败条件', '卷末状态'])]),
  Object.freeze([2, '对抗弧', Object.freeze(['对手主动计划', '对手资源与优势', '逐级反制', '误判与信息差'])]),
  Object.freeze([3, '回报弧', Object.freeze(['升级回报', '关系回报', '谜团回报', '情绪回报'])]),
  Object.freeze([4, '转折弧', Object.freeze(['中段重定义', '最低谷', '高潮选择', '不可逆代价', '新债务'])]),
])

/**
 * 阶段确认记录文件名：`<volume>-<phase>.json`。
 * @param {string} volume - 卷 ID，例如 `volume-01`。
 * @param {string} phase - 子阶段，例如 `P6a`。
 * @returns {string} 文件名（不含目录）。
 */
export function phaseRecordName(volume, phase) {
  return `${volume}-${phase}.json`
}

/**
 * 章节确认记录文件名：`<volume>-P6c-chapter-<unit:02d>-<chapter:02d>.json`。
 * @param {string} volume - 卷 ID。
 * @param {number} unitNumber - 单元号。
 * @param {number} chapterNumber - 章节号。
 * @returns {string} 文件名（不含目录）。
 */
export function chapterRecordName(volume, unitNumber, chapterNumber) {
  return `${volume}-P6c-chapter-${pad2(unitNumber)}-${pad2(chapterNumber)}.json`
}

/**
 * 取卷 ID 末尾的编号；取不到返回 `undefined`。
 * @param {string} volume - 卷 ID，例如 `volume-05`。
 * @returns {number|undefined} 编号，或者无法解析时的 `undefined`。
 */
export function volumeNumber(volume) {
  const token = lastSegment(volume)
  return /^\d+$/.test(token) ? Number.parseInt(token, 10) : undefined
}

/**
 * 拆出卷 ID 的"前缀"与数字位数。
 *
 * 位数取原始片段长度（至少 2），以保住项目自身的编号约定
 * （`volume_outline_draft` 生成下一卷时用的是 `:02d`）。
 * 早先的实现在这里用 `len(str(number))`，于是 `volume-05` 会被算成
 * `volume--04`、`VOL-007` 会被算成 `VOL-0-06` —— 上一卷角色状态目录
 * 因此永远找不到，P6a 从第 5 卷起被永久卡住。
 * @param {string} volume - 卷 ID。
 * @returns {[string, number]} `[前缀, 位数]`。
 */
function volumePrefixAndWidth(volume) {
  const token = lastSegment(volume)
  const width = /^\d+$/.test(token) ? Math.max(2, token.length) : 2
  const prefix = volume.includes('-') ? volume.slice(0, volume.length - token.length - 1) : 'volume'
  return [prefix, width]
}

/**
 * 上一卷的卷 ID；第一卷（或无法解析编号时）返回 `undefined`。
 * @param {string} volume - 卷 ID，例如 `volume-05`。
 * @returns {string|undefined} 上一卷 ID，例如 `volume-04`。
 */
export function previousVolume(volume) {
  const number = volumeNumber(volume)
  if (number === undefined || number <= 1) return undefined
  const [prefix, width] = volumePrefixAndWidth(volume)
  return `${prefix}-${padNumber(number - 1, width)}`
}

/**
 * `volume.rsplit("-", 1)[-1]` 的等价实现。
 * @param {string} volume - 卷 ID。
 * @returns {string} 最后一段（无 `-` 时即原串）。
 */
function lastSegment(volume) {
  const index = volume.lastIndexOf('-')
  return index < 0 ? volume : volume.slice(index + 1)
}

/**
 * 两位零填充（Python 的 `:02d`；负数按 Python 口径保留符号位）。
 * @param {number} value - 整数。
 * @returns {string} 至少两位的十进制字符串。
 */
function pad2(value) {
  const text = String(Math.trunc(value))
  if (text.startsWith('-')) return `-${text.slice(1).padStart(2, '0')}`
  return text.padStart(2, '0')
}

/**
 * 按给定宽度零填充（Python 的 `:0{width}d`）。
 * @param {number} value - 整数。
 * @param {number} width - 总位数。
 * @returns {string} 十进制字符串。
 */
function padNumber(value, width) {
  const text = String(Math.trunc(value))
  if (text.startsWith('-')) return `-${text.slice(1).padStart(width, '0')}`
  return text.padStart(width, '0')
}
