/**
 * Evidence-bound dynamic character state changes for ChapterDelta.
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/character_state.py`。
 *
 * 契约要点（与源实现逐条对应，改动即为破坏契约）：
 *
 * - 返回的是**结构化字典**，不是异常也不是文本：`{target, field, kind, new, evidence}`，
 *   字段名保持 snake_case（它们直接进 ChapterDelta 的落盘结构）。
 * - 三类失败用 {@link CharacterStateError} 抛出，`message` 就是源实现的稳定诊断码文本，
 *   逐字符照抄（含 `CHARACTER_STATE_FIELDS_MISSING: a, b` 的 `", "` 分隔与顺序）。
 * - 字段缺失列表的顺序即 {@link FIELDS} 的声明顺序（Python `dict` 保序，JS 对象字面量同样保序）。
 * - 锚点用**稳定实体 ID**（去掉卷后缀），卷实例只出现在证据与 `- 本卷对象：` 尾行里。
 *
 * @module runtime/character-state
 */

/**
 * 对象 ID 语法与设定侧一致：大写字母开头，可含数字、下划线、连字符**与中文**。
 * 只接受 ASCII 会让 `CHAR-沈砚` 这类合法 ID 在回写动态状态时直接抛错（T57）。
 *
 * Python 用 `_ID_PATTERN.fullmatch(...)`；JS 对应 `^...$` 全串匹配。
 * 注意 Python 的 `+` 要求首字母之后**至少还有一个**字符：单字符 ID `A` 不合法。
 */
const ID_PATTERN = /^[A-Z][A-Z0-9_\-\u4e00-\u9fff]+$/

/**
 * 卷后缀（`CHAR-A-V01`）：状态锚点必须落在**稳定实体**上，不是卷实例。
 * Python `sub` 无 `count` 时替换所有匹配；这里用 `g` 标志保持同等行为。
 */
const VOLUME_SUFFIX_RE = /-V[0-9]{2,}$/g

/**
 * 动态人物状态的非法输入：ID 不合法、证据缺失、字段不全。
 * 源实现继承 `ValueError`，这里继承 `Error`（JS 无 `ValueError`）。
 */
export class CharacterStateError extends Error {
  /**
   * @param {string} message - 稳定诊断码文本（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'CharacterStateError'
  }
}

/**
 * 动态人物状态字段 → 正文里的中文标签。
 *
 * **顺序即输出顺序**：`buildCharacterStateChange` 按此顺序拼行，缺字段诊断码里的
 * 字段清单也按此顺序。不要重排。
 * @type {Readonly<Record<string, string>>}
 */
export const FIELDS = Object.freeze({
  explicit_goal: '显性目标',
  deep_desire: '深层欲望',
  core_fear: '核心恐惧',
  false_belief: '错误信念',
  current_judgment: '当前判断',
  unspoken_need: '未说出口的诉求',
  emotional_aftershock: '情绪余波',
  relationship_tension: '关系张力',
  last_choice_and_cost: '最近关键选择与代价',
  limits: '能力、资源与底线',
})

/**
 * 从对象 ID 取回**稳定实体 ID**：`CHAR-沈砚-V02` → `CHAR-沈砚`。
 *
 * 动态人物状态必须按实体累积：按卷实例 ID 建锚点时，换一卷就诞生一个"新人"，
 * 上一卷的目标、恐惧与关系全部读不到（方案 8.3-1、T44）。
 *
 * @param {string|null|undefined} characterId - 任意对象 ID（可为空）。
 * @returns {string} 去掉卷后缀并 `trim` 后的文本；空输入返回空串（本函数不校验语法）。
 */
export function stableEntityId(characterId) {
  const text = String(characterId ?? '').trim()
  return text.replace(VOLUME_SUFFIX_RE, '')
}

/**
 * 把一次动态人物状态变更构造成 ChapterDelta 的一个 append change。
 *
 * 校验顺序与源实现一致：先 ID、再证据、最后逐字段。因此同时给坏 ID 与空证据时，
 * 抛出的永远是 `CHARACTER_STATE_ID_INVALID`。
 *
 * @param {string} characterId - 对象 ID（`CHAR-SULI` 或 `CHAR-沈砚-V02`）；
 *   前后空白会被剥离后再校验。
 * @param {Record<string, unknown>} state - 十个 {@link FIELDS} 键的取值映射；
 *   每个值都会被 `String(...)` 化后 `trim`，空值视为缺失。
 * @param {{evidence: string}} options - 必需；`evidence` 为正文证据（非空即可）。
 * @returns {{target: string, field: string, kind: string, new: string, evidence: string}}
 *   `target` 恒为 `"roles/dynamic"`，`kind` 恒为 `"append"`，
 *   `field` 为 `ROLE-<稳定实体 ID>`，`new` 为多行 Markdown 片段（LF 连接，无尾随换行）。
 * @throws {CharacterStateError} `CHARACTER_STATE_ID_INVALID`：ID 不匹配 {@link ID_PATTERN}。
 * @throws {CharacterStateError} `CHARACTER_STATE_EVIDENCE_REQUIRED`：证据为空或全空白。
 * @throws {CharacterStateError} `CHARACTER_STATE_FIELDS_MISSING: <f1, f2>`：任一字段为空。
 */
export function buildCharacterStateChange(characterId, state, { evidence } = {}) {
  const id = String(characterId ?? '').trim()
  if (!ID_PATTERN.test(id)) {
    throw new CharacterStateError('CHARACTER_STATE_ID_INVALID')
  }
  if (!String(evidence ?? '').trim()) {
    throw new CharacterStateError('CHARACTER_STATE_EVIDENCE_REQUIRED')
  }
  const source = state ?? {}
  const missing = Object.keys(FIELDS).filter((key) => !String(source[key] ?? '').trim())
  if (missing.length > 0) {
    throw new CharacterStateError(`CHARACTER_STATE_FIELDS_MISSING: ${missing.join(', ')}`)
  }
  // 锚点用稳定实体 ID：同一人物跨卷共用一条状态轴，卷实例只在证据里出现。
  const anchor = `ROLE-${stableEntityId(id)}`
  const lines = [`## ${anchor} 动态人物状态`]
  for (const [key, label] of Object.entries(FIELDS)) {
    lines.push(`- ${label}：${String(source[key]).trim()}`)
  }
  lines.push(`- 证据：${String(evidence).trim()}`)
  if (anchor !== `ROLE-${id}`) {
    lines.push(`- 本卷对象：${id}`)
  }
  return {
    target: 'roles/dynamic',
    field: anchor,
    kind: 'append',
    new: lines.join('\n'),
    evidence: String(evidence).trim(),
  }
}
