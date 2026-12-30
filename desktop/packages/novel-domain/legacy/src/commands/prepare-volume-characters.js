/**
 * 为指定卷准备角色对象（**只读规划**；不写任何文件）。
 *
 * 方案第 6.2 节的落地入口。它回答四个问题，并把答案交回给作者/代理去生成正文：
 *
 * 1. 目标是哪一卷？（显式传入或从库内已存在的卷推断；多卷并存时**不猜**）
 * 2. 本卷需要哪些角色？（required / candidate / excluded，含继续出场、回归、退出）
 * 3. 依据是什么？（上一卷**已提交**的卷末状态包，或明确标注的预规划草案）
 * 4. 每个角色的本卷对象落在哪个文件？（唯一路由函数给出的具体路径）
 *
 * 它**不写** Story Bible：角色正文由模型或作者产出经审阅后，再由
 * `apply-story-bible-plan.js` 以"具体文件 + 内容摘要"的形式写入（方案 10.2.2）。
 *
 *     node -e "import('./src/commands/prepare-volume-characters.js').then(m => m.runPrepareVolumeCharacters(['.', '--volume', 'volume-02', '--json']))"
 *
 * 退出码：0 = 计划可评审（`status` 不是 `blocked`）；1 = `status` 是 `blocked`；
 * 2 = 参数不可用（缺位置参数、取值非法）。
 *
 * 源实现：`novel-setting-skill/scripts/prepare_volume_characters.py`（`main(argv) -> int`）。
 * 本模块只做参数校验、输出组装与错误码映射；领域逻辑一律从 `../story-bible/*.js` 导入。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout/stderr
 * 本来就是 UTF-8，返回的 `stdout` 字符串始终是 UTF-8（见 `cli-run.js` 的 `utf8StdioNoop`）。
 *
 * @module commands/prepare-volume-characters
 */

import { isAbsolute, join } from 'node:path'

import {
  appendOption,
  commandResult,
  emitJson,
  flag,
  option,
  parseArgvOrError,
  positional,
  resolveArgvPath,
} from './cli-run.js'
import { resolveStoryBible } from '../lib/paths.js'
import {
  checkVolumeRoster,
  indexObjectCards,
  loadVolumeManifest,
  resolveTargetVolume,
} from '../story-bible/identity.js'
import {
  normalizeVolumeToken,
  objectPath,
  volumeNumber,
  volumeObjectId,
} from '../story-bible/object-paths.js'
import { readSourceText } from '../story-bible/textcache.js'
import { CHARACTER_CARD_FIELDS, filledField } from '../story-bible/volume-audit.js'
import { loadVolumeEndState, packageDigest, resolveStateBasis } from '../story-bible/volume-state.js'

/** 命令名与 usage：两者都是 argparse 为源脚本 `prepare_volume_characters.py` 生成的原文。 */
const PROG = 'prepare_volume_characters.py'
const USAGE = [
  'usage: prepare_volume_characters.py [-h] [--volume VOLUME]',
  '                                    [--state-package STATE_PACKAGE]',
  '                                    [--allow-planned] [--role ROLE]',
  '                                    [--candidate CANDIDATE]',
  '                                    [--excluded EXCLUDED] [--json]',
  '                                    root',
].join('\n')

/** 参数声明，顺序即源实现的 `add_argument` 顺序。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--volume', { default: null, help: '目标卷（缺省按库内已存在的卷推断）' }),
  option('--state-package', {
    default: null,
    help: '上一卷的卷末状态包（创作侧 export_volume_end_state.py 导出）',
  }),
  flag('--allow-planned', {
    help: '允许用未提交/预规划的状态包，产出 planned-ending 草案',
  }),
  appendOption('--role', { help: '本卷 required 角色实体 ID（可重复）' }),
  appendOption('--candidate', { help: '候选角色实体 ID（可重复）' }),
  appendOption('--excluded', { help: '本卷明确不采用的角色实体 ID（可重复）' }),
  flag('--json', { name: 'as-json' }),
]

/**
 * Python `repr()` 的标量形状（`None` / `True` / 字符串加单引号）。
 *
 * 只用于把 `f"{value!r}"` 的可见文案拼得逐字一致——源实现在这些位置只会拿到
 * 标量或 `None`。容器走 `JSON.stringify` 只是"可打印"的兜底。
 * @param {unknown} value - 要渲染的值。
 * @returns {string} Python `repr` 形状的文本。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'string') return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return String(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * Python `str()` 的标量形状（`None` / `True` / `False`）。
 *
 * f-string 里的裸 `{value}` 走的是 `str()`，与 {@link pyRepr} 的引号规则不同；
 * 输出报表里两种都有，不能互相替代。
 * @param {unknown} value - 要渲染的值。
 * @returns {string} Python `str` 形状的文本。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

/**
 * Python `sorted()` 的码点序比较器。
 *
 * 不能用 JS 默认的 `Array#sort()`：它按 UTF-16 码元排序，非 BMP 字符（代理对）的
 * 顺序与 Python 的码点序不同。稳定 ID 通常是 ASCII，但"通常"不是契约。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 负数/零/正数。
 */
function compareCodePoints(left, right) {
  const a = [...String(left)]
  const b = [...String(right)]
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const x = a[index].codePointAt(0)
    const y = b[index].codePointAt(0)
    if (x !== y) return x < y ? -1 : 1
  }
  return a.length - b.length
}

/**
 * 从选项对象取一个值，同时接受 camelCase 与源实现的 snake_case 拼写。
 * @param {Record<string, unknown>} options - 选项对象。
 * @param {string} camel - camelCase 键名。
 * @param {string} snake - snake_case 键名。
 * @param {unknown} fallback - 两者都缺失时的缺省值。
 * @returns {unknown} 取到的值。
 */
function optionValue(options, camel, snake, fallback) {
  if (options === null || options === undefined) return fallback
  if (options[camel] !== undefined) return options[camel]
  if (options[snake] !== undefined) return options[snake]
  return fallback
}

/**
 * 读文件失败的判据：Python 侧捕的是 `(OSError, UnicodeError)`。
 *
 * JS 侧对应 Node 的 fs 错误（带字符串 `code`，如 `ENOENT` / `EISDIR`）与
 * `readSourceText` 在非法 UTF-8 上抛出的 `TypeError`（严格解码，见 `textcache.js`）。
 * @param {unknown} error - 捕获到的异常。
 * @returns {boolean} 是否属于"读不到"而不是编程错误。
 */
function isReadFailure(error) {
  return typeof error?.code === 'string' || error instanceof TypeError
}

/**
 * 目标卷的上一卷；第一卷（或卷号无法规范化）返回 `null`。
 * @param {unknown} volume - 目标卷号。
 * @returns {string|null} 上一卷卷号。
 */
function previousVolumeOf(volume) {
  const number = volumeNumber(volume)
  if (number === undefined || number <= 1) return null
  return normalizeVolumeToken(number - 1) ?? null
}

/**
 * 找该实体**截至本卷之前**最近一次适用的角色卡。
 *
 * 隔卷回归必须靠这条链：角色可能在 N−2 或更早出场，N−1 缺席。只看上一卷目录会得出
 * "没有来源卡"，于是要么伪造一张上一卷卡，要么让回归角色拿不到状态依据（方案 7.3）。
 *
 * @param {string} root - story-bible 根目录。
 * @param {string} entityId - 稳定实体 ID。
 * @param {{before?: unknown}} options - 本卷卷号（不含本卷）。
 * @returns {Record<string, any>|null} 最近一次适用卡；找不到时 `null`。
 */
function latestKnownObjectFor(root, entityId, options = {}) {
  const limit = volumeNumber(options.before)
  const index = indexObjectCards(root)
  /** @type {Record<string, any>|null} */
  let best = null
  let bestNumber = -1
  for (const card of index.cards) {
    if (card.type !== 'character' || card.entity_id !== entityId) continue
    const number = volumeNumber(card.volume || card.volume_in_path)
    if (number === undefined) continue
    if (limit !== undefined && number >= limit) continue
    if (number > bestNumber) {
      best = card
      bestNumber = number
    }
  }
  return best
}

/**
 * 卷内既有对象与清单（只读）。
 * @param {string} root - story-bible 根目录。
 * @param {string} volume - 目标卷号。
 * @returns {{manifest: Record<string, any>|null, manifest_issues: string[],
 *   objects: Array<Record<string, any>>, index: object}} 卷内输入。
 */
function collectInputs(root, volume) {
  const [manifest, loadIssues] = loadVolumeManifest(root, volume)
  const index = indexObjectCards(root)
  const inVolume = index.cards.filter(
    (card) => card.volume === volume || card.volume_in_path === volume,
  )
  return { manifest, manifest_issues: loadIssues, objects: inVolume, index }
}

/**
 * 卷内已有的角色实体 ID（确定性排序）。
 * @param {string} root - story-bible 根目录。
 * @param {string} volume - 目标卷号。
 * @returns {string[]} 实体 ID 列表。
 */
function entityIdsInVolume(root, volume) {
  const index = indexObjectCards(root)
  const found = new Set()
  for (const card of index.cards) {
    if (card.type !== 'character') continue
    if (card.volume === volume || card.volume_in_path === volume) {
      if (card.entity_id) found.add(card.entity_id)
    }
  }
  return [...found].sort(compareCodePoints)
}

/**
 * 本卷角色"准备完成"的实际判定（不作 `Boolean(existing)` 的替代）。
 *
 * 方案 2.8 要修的就是"存在一张文件就算 ready"。这里要求四件事同时成立：
 *
 * 1. 本卷有**唯一**有效对象（多张时由调用方按冲突阻塞）；
 * 2. frontmatter 状态是 `confirmed`（设定审阅通过，不是 draft）；
 * 3. 采用状态是 `adopted`（本卷决定用它，而不是仅 compatible／candidate）；
 * 4. 正文字段完整——由卷审计的同一套字段判定复用，避免两处各写一份标准。
 *
 * @param {Record<string, any>|null} card - 本卷唯一有效对象，或 `null`。
 * @param {{root?: string|null, io?: object}} [options] - story-bible 根目录与 IO 注入点。
 * @returns {[string, string[]]} `preparation` 状态与缺口清单。
 */
function preparationState(card, options = {}) {
  const root = options.root ?? null
  const io = options.io ?? {}
  if (card === null || card === undefined) {
    return ['pending', ['本卷还没有该实体的角色对象']]
  }
  const gaps = []
  if (!card.id) gaps.push('缺少稳定对象 ID')
  if (card.status !== 'confirmed') {
    gaps.push(`status 是 ${pyRepr(card.status)}，必须是 confirmed`)
  }
  const adoption = card.adoption
  if (adoption !== 'adopted') {
    gaps.push(`adoption 是 ${pyRepr(adoption)}，本卷正式使用需要 adopted`)
  }
  let text = ''
  const path = card.path
  const candidatePaths = []
  if (typeof path === 'string' && path) {
    // Python 侧是 `Path(path)`：相对路径相对**当前工作目录**解析，不会被绝对化。
    // 第二个候选才是相对 story-bible 根；两个都试，与源实现的顺序一致。
    candidatePaths.push(resolveArgvPath(path, io))
    if (root !== null && !isAbsolute(path)) candidatePaths.push(join(root, path))
  }
  for (const candidate of candidatePaths) {
    try {
      text = readSourceText(candidate)
    } catch (error) {
      if (!isReadFailure(error)) throw error
      continue
    }
    if (text) break
  }
  if (text) {
    for (const label of CHARACTER_CARD_FIELDS) {
      if (!filledField(text, label)) gaps.push(`缺少或未填写：${label}`)
    }
  } else {
    gaps.push('无法读取卡正文，字段完整度不可核验')
  }
  return [gaps.length === 0 ? 'ready' : 'pending', gaps]
}

/**
 * 生成"本卷角色准备"只读计划包（确定性；不写文件）。
 *
 * 源实现 `plan_volume_characters(root, *, volume, state_package, allow_planned,
 * required_entities, candidate_entities, excluded_entities)` 的直接移植。
 *
 * @param {string} root - 项目根目录（`resolveStoryBible` 之后的 story-bible 目录）。
 * @param {object} [options] - 选项。
 * @param {unknown} [options.volume] - 目标卷；缺省时按库内已存在的卷推断（多卷并存即阻塞）。
 * @param {unknown} [options.statePackage] - 上一卷卷末状态包路径；`state_package` 亦可。
 * @param {boolean} [options.allowPlanned] - 允许未提交/预规划状态包降级为 planned-ending；`allow_planned` 亦可。
 * @param {Iterable<string>} [options.requiredEntities] - 显式 required 实体；`required_entities` 亦可。
 * @param {Iterable<string>} [options.candidateEntities] - 显式 candidate 实体；`candidate_entities` 亦可。
 * @param {Iterable<string>} [options.excludedEntities] - 显式 excluded 实体；`excluded_entities` 亦可。
 * @param {object} [options.io] - IO 注入点（只用 `cwd` 解析相对路径）。
 * @returns {Record<string, any>} 计划包。`writes_files` 恒为 `false`；目标卷无法确定时返回
 *   `status: 'blocked'` 的最小包（不含 `volume_id`／`roles` 之外的字段），与源实现一致。
 */
export function planVolumeCharacters(root, options = {}) {
  const io = options.io ?? {}
  const storyBible = String(root)
  const volume = optionValue(options, 'volume', 'volume', undefined)
  const statePackage = optionValue(options, 'statePackage', 'state_package', null)
  const allowPlanned = optionValue(options, 'allowPlanned', 'allow_planned', false) === true
  const requiredEntities = optionValue(options, 'requiredEntities', 'required_entities', []) ?? []
  const candidateEntities = optionValue(options, 'candidateEntities', 'candidate_entities', []) ?? []
  const excludedEntities = optionValue(options, 'excludedEntities', 'excluded_entities', []) ?? []

  const decision = resolveTargetVolume(storyBible, volume ?? undefined)
  if (!decision.ok) {
    return {
      version: 1,
      mode: 'prepare-volume-characters',
      status: 'blocked',
      blocking_reasons: [decision.message],
      candidates: decision.candidates,
      roles: [],
      writes_files: false,
    }
  }
  const token = decision.volume
  const previous = previousVolumeOf(token)
  const inputs = collectInputs(storyBible, token)
  const blocking = []
  const warnings = []

  /** @type {Record<string, any>|null} */
  let payload = null
  if (statePackage !== null && statePackage !== undefined) {
    const [loaded, loadIssues] = loadVolumeEndState(resolveArgvPath(String(statePackage), io))
    payload = loaded
    warnings.push(...loadIssues.map((item) => item.message))
  } else if (previous !== null) {
    warnings.push(
      `未提供 --state-package：准备 ${token} 需要上一卷（${previous}）**已提交**的卷末状态。`
      + '没有它只能用预规划模式（--allow-planned），而计划不能当已发生事实。',
    )
  }
  const basis = resolveStateBasis(payload, {
    volume: token,
    allowPlanned,
    previousVolume: previous,
  })
  if (!basis.ok) blocking.push(basis.message)
  warnings.push(...basis.warnings)

  // 角色集合：清单优先。清单缺失时**只把上一卷既有实体列为候选建议**，不再直接当成
  // required——"上一卷所有人物自动进入下一卷"正是本方案要否掉的行为（方案 2.8、7.2-1、T33）。
  const assumptions = []
  const required = []
  const candidates = []
  const excluded = []
  const manifestRoles = inputs.manifest === null ? undefined : inputs.manifest.roles
  const manifestPresent = isMappingLike(inputs.manifest) && Boolean(manifestRoles)
  const roleEntries = Array.isArray(manifestRoles) ? manifestRoles : []
  if (manifestPresent) {
    for (const role of roleEntries) {
      const entityId = String(role?.entity_id || '')
      if (!entityId) continue
      const state = role.role_state
      if (state === 'candidate') candidates.push(entityId)
      else if (state === 'excluded') excluded.push(entityId)
      else required.push(entityId)
    }
  } else {
    const sourceVolume = previous ?? token
    const inherited = entityIdsInVolume(storyBible, sourceVolume)
    if (inherited.length > 0) {
      for (const entity of inherited) {
        if (!candidates.includes(entity)) candidates.push(entity)
      }
      assumptions.push(
        `${token} 还没有分卷清单：${sourceVolume} 的既有角色只作为**候选建议**列出`
        + `（${inherited.length} 个实体），不自动进入 required。请用 --role 显式指定本卷出场角色，`
        + '或先写入分卷清单，再进入本卷角色准备。',
      )
    }
  }
  for (const item of requiredEntities) if (!required.includes(item)) required.push(item)
  for (const item of candidateEntities) {
    if (!candidates.includes(item) && !required.includes(item)) candidates.push(item)
  }
  for (const item of excludedEntities) if (!excluded.includes(item)) excluded.push(item)

  // required / candidate / excluded 必须互斥：同一实体不能同时处在多个集合（T29）。
  // 先按"显式声明 + 清单"检查重叠再去做去重，否则去重会把非法输入悄悄抹平。
  const requestedTwice = new Set([
    ...intersect(requiredEntities, candidateEntities),
    ...intersect(requiredEntities, excludedEntities),
    ...intersect(candidateEntities, excludedEntities),
  ])
  for (const entityId of [...requestedTwice].sort(compareCodePoints)) {
    blocking.push(
      `实体 ${entityId} 同时出现在 required 与 candidate/excluded：`
      + '本卷采用集合必须互斥，不能靠优先级偷偷选择',
    )
  }
  for (const role of manifestPresent ? roleEntries : []) {
    const entityId = String(role?.entity_id || '')
    const state = role?.role_state
    if (!entityId) continue
    if (state === 'required'
      && (candidateEntities.includes(entityId) || excludedEntities.includes(entityId))) {
      blocking.push(
        `实体 ${entityId} 在清单里是 required，却被显式列为 candidate/excluded：`
        + '两处冲突必须先解决',
      )
    }
  }
  const requiredFinal = required.filter((item) => !excluded.includes(item))

  const roster = checkVolumeRoster(storyBible, token)
  const conflicts = roster.conflicts
  for (const conflict of conflicts) {
    blocking.push(
      `实体 ${conflict.entity_id} 在本卷已有多个有效对象：`
      + conflict.objects.map((item) => pyStr(item.path)).join('、'),
    )
  }
  const scopedEntities = new Set(roster.roles.map((item) => item.entity_id))

  const roles = []
  const allEntities = [...new Set([...requiredFinal, ...candidates, ...excluded])].sort(compareCodePoints)
  for (const entityId of allEntities) {
    const roleState = excluded.includes(entityId)
      ? 'excluded'
      : (candidates.includes(entityId) ? 'candidate' : 'required')
    const targetId = volumeObjectId(entityId, token)
    const targetPath = objectPath('character', {
      scope: 'volume',
      volume: token,
      objectId: targetId,
    })
    const existing = inputs.objects.filter((card) => card.entity_id === entityId)
    // 隔卷回归：本卷没有卡时向前找最近一次适用卡，并如实记录它来自哪一卷。
    const previousCard = latestKnownObjectFor(storyBible, entityId, { before: token })
    let sourceVolume = token
    if (existing.length > 0) {
      sourceVolume = token
    } else if (previousCard !== null) {
      sourceVolume = String(
        previousCard.volume || previousCard.volume_in_path || previous || token,
      )
    }
    const existingCard = existing.length === 1 ? existing[0] : null
    const [preparation, gaps] = preparationState(existingCard, { root: storyBible, io })
    roles.push({
      entity_id: entityId,
      role_state: roleState,
      target_object_id: targetId ?? null,
      target_path: targetPath ?? null,
      existing_object: existingCard ? (existingCard.id ?? null) : null,
      existing_path: existingCard ? (existingCard.path ?? null) : null,
      existing_adoption: existingCard ? (existingCard.adoption ?? null) : null,
      existing_card_volume: existingCard
        ? String(existingCard.volume || existingCard.volume_in_path)
        : null,
      source_volume: sourceVolume,
      state_source_card: previousCard ? (previousCard.path ?? null) : null,
      state_source_volume: previousCard
        ? String(previousCard.volume || previousCard.volume_in_path)
        : null,
      state_basis: basis.state_basis,
      preparation,
      preparation_gaps: gaps,
      illustration: targetId ?? null,
    })
    if (targetPath === undefined) {
      blocking.push(`无法为 ${entityId} 计算本卷对象路径（卷号 ${token}）`)
    }
  }
  if (roles.length === 0) {
    if (manifestPresent) {
      blocking.push(
        `${token} 的清单里没有任何角色条目：清单存在但角色集合为空，`
        + '请先确认本卷需要哪些人物',
      )
    } else {
      blocking.push(
        `${token} 的角色集合是空的：请用 --role 指定本卷出场角色，`
        + '或先建立上一卷/本卷的分卷清单',
      )
    }
  }
  const requiredRoles = roles.filter((role) => role.role_state === 'required')
  const requiredReady = requiredRoles.filter((role) => role.preparation === 'ready')
  // 计划依据与实际依据分开（方案 7.5）：planning_ready 只说明"足以展开计划"，
  // production_ready 才说明"可以正式写作"。
  const planningReady = requiredRoles.length > 0 && conflicts.length === 0
  const productionReady = planningReady
    && !(basis.state_basis === null || basis.state_basis === ''
      || basis.state_basis === 'initial' || basis.state_basis === 'planned-ending')
    && requiredReady.length === requiredRoles.length
    && blocking.length === 0
  if (basis.state_basis === 'planned-ending') {
    warnings.push(
      '当前状态依据是 **planned-ending**（预规划）：可以展开计划、产出草案，'
      + '但不能进入正式写作；前卷正式提交后必须逐字段校准再重新判定',
    )
  }
  return {
    version: 1,
    mode: 'prepare-volume-characters',
    status: blocking.length > 0 ? 'blocked' : 'review',
    volume_id: token,
    previous_volume: previous,
    state_basis: basis.state_basis,
    state_package: {
      path: statePackage ? String(statePackage) : null,
      volume: basis.package_volume,
      committed_through: basis.committed_through,
      digest: payload ? packageDigest(payload) : null,
    },
    roles,
    required: requiredRoles.map((role) => role.entity_id),
    required_ready: requiredReady.map((role) => role.entity_id),
    required_pending: requiredRoles
      .filter((role) => role.preparation !== 'ready')
      .map((role) => role.entity_id),
    candidates: roles.filter((role) => role.role_state === 'candidate').map((role) => role.entity_id),
    excluded: roles.filter((role) => role.role_state === 'excluded').map((role) => role.entity_id),
    manifest_present: manifestPresent,
    scoped_entities: [...scopedEntities].filter((item) => item).sort(compareCodePoints),
    planning_ready: planningReady,
    production_ready: productionReady,
    assumptions,
    warnings,
    blocking_reasons: blocking,
    next_steps: [
      '逐角色产出本卷状态正文（继承稳定身份，只更新本卷确有变化的字段）',
      '把生成好的正文写成 write-file 变更计划的 content，并给出 content_digest',
      '用 apply_story_bible_plan.py 先 dry-run，再 --execute 写入本卷目录',
      '写入后更新分卷清单与立绘工作项，再回到 P6a 确认卷纲',
    ],
    writes_files: false,
  }
}

/**
 * 两个可迭代集合的交集（按 `Set` 去重）。
 * @param {Iterable<string>} left - 左集合。
 * @param {Iterable<string>} right - 右集合。
 * @returns {Set<string>} 交集。
 */
function intersect(left, right) {
  const other = new Set([...right])
  const result = new Set()
  for (const item of left) if (other.has(item)) result.add(item)
  return result
}

/**
 * `isinstance(value, dict)` 的等价判据（非数组的普通对象）。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否为映射。
 */
function isMappingLike(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 人类可读的计划报表（`_print_plan` 的逐行移植，含结尾换行）。
 * @param {Record<string, any>} plan - 计划包。
 * @returns {string} 报表文本。
 */
export function renderVolumeCharacterPlan(plan) {
  let out = ''
  out += `角色准备计划：${pyStr(plan.volume_id)}（${pyStr(plan.status)}）\n`
  out += `- 状态依据：${pyStr(plan.state_basis)}`
    + `（上一卷：${plan.previous_volume || '无'}）\n`
  const pkg = plan.state_package || {}
  if (pkg.path) {
    out += `- 状态包：${pkg.path}（截止章节 ${pyStr(pkg.committed_through)}）\n`
  }
  for (const role of plan.roles || []) {
    out += `- [${role.role_state}] ${role.entity_id} → ${pyStr(role.target_path)}`
      + `（依据 ${role.state_basis}；${role.preparation}）\n`
  }
  for (const item of plan.assumptions || []) out += `假设：${item}\n`
  for (const item of plan.warnings || []) out += `警告：${item}\n`
  for (const item of plan.blocking_reasons || []) out += `BLOCKED: ${item}\n`
  out += '这是只读计划：没有创建、修改或删除任何文件。\n'
  return out
}

/**
 * 运行"本卷角色准备"命令。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口（只用 `cwd`）。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是计划包本身（与 `--json` 的 stdout 同源）。
 * @throws {TypeError|RangeError} 编程错误原样抛出。
 */
export async function runPrepareVolumeCharacters(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const values = parsed.values
  const root = resolveStoryBible(resolveArgvPath(values.root, io))
  const plan = planVolumeCharacters(root, {
    volume: values.volume,
    statePackage: values['state-package'],
    allowPlanned: values['allow-planned'] === true,
    requiredEntities: values.role,
    candidateEntities: values.candidate,
    excludedEntities: values.excluded,
    io,
  })
  const asJson = values['as-json'] === true
  const stdout = asJson ? emitJson(plan) : renderVolumeCharacterPlan(plan)
  return commandResult({
    exitCode: plan.status === 'blocked' ? 1 : 0,
    stdout,
    data: plan,
  })
}