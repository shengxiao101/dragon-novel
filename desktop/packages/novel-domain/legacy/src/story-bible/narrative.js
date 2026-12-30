/**
 * 对 Story Bible 执行可解释的叙事结构启发式审计。
 *
 * `story_bible/narrative.py` 的 ESM 移植。本模块是**纯只读**审计：它只读
 * `story-bible/**` 的 `*.md`，产出 {@link Issue} 列表，绝不写盘。整次 `audit` 调用被
 * 包在一个 `textcache` 读取作用域里（对应 Python 的 `@scoped`），所以同一次审计里
 * 结构层、叙事层、副卡层重复读同一文件只读一次。
 *
 * 等价要点：
 *
 * - 诊断码与中文文案**逐字符照抄**（含全角标点、顿号、`！`、`「」`）。
 * - Python `f"{value!r}"` 的位置用本地 `pyRepr` 复刻 `repr()`（字符串带引号、
 *   `None`/`True`/`False` 原样），`f"{value}"` 的位置用 `pyStr` 复刻 `str()`。
 * - `str.strip()` / `str.splitlines()` / `re` 的 `\s` 与 `\d` 都按 Python 语义实现：
 *   JS 的 `\s` **多**匹配 `U+FEFF` 而**少**匹配 `U+001C`–`U+001F` 与 `U+0085`，
 *   因此空白字符集显式写出（见 {@link PY_SPACE_CLASS}）。
 * - `_candidate_lines` / `_line_index` / `_body_fields_cached` 三个 `lru_cache(maxsize=16)
 *   在 JS 侧用 Map 复刻（命中即挪到队尾、超限淘汰最早项）。
 * - 已知差异（无法逐字符等价，且只影响病态输入）：
 *   1. `\d` 只匹配 ASCII 数字（Python 还匹配其它 Unicode 十进制数字）；
 *   2. `str.isdigit()` 会接受上标数字（`int("²")` 在 Python 里本就会抛 `ValueError`），
 *      此处按 ASCII 数字判断；
 *   3. 读取失败只拦 Node 的 IO 错误（带 `code` 的 `Error`）与解码失败（`TypeError`），
 *      对应 Python 的 `except (OSError, UnicodeError)`；其它异常照常上抛；
 *   4. **新增**诊断码 `NARRATIVE_FRONTMATTER_INVALID`（warning）：源实现把 frontmatter
 *      解析失败的文档**静默丢弃**，于是那张卡一条诊断都没有，而引用它的卡会拿到
 *      「引用未登记对象」的假诊断。这里改为明确报出一条并把能取到的 ID 登记进已知集合。
 *
 * @module story-bible/narrative
 */

import { readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import { issue } from '../lib/diagnostics.js'
import { errorMessage } from '../lib/errors.js'
import {
  DERIVED_ROOT_PARTS,
  hasReparseComponent,
  isReparsePoint,
  relativePosix,
} from '../lib/paths.js'
import { isValidId, parseFrontmatter, VALID_STATUSES, VALID_TYPES } from './contracts.js'
import {
  COMPAT_ADJUSTED,
  isolationViolationsOf,
  listCards,
  SECONDARY,
} from './secondary-cards.js'
import { readSourceText, scoped } from './textcache.js'

/**
 * One diagnostic finding produced by this module.
 * @typedef {import('../lib/diagnostics.js').Issue} Issue
 */

/**
 * 一个已解析的叙事文档。
 * @typedef {object} Document
 * @property {string} path - 磁盘上的绝对路径。
 * @property {string} relative - story-bible 相对的 POSIX 路径。
 * @property {Record<string, any>} metadata - 解析出的 frontmatter。
 * @property {string} text - 文件全文。
 * @property {string|null} requirementKey - {@link REQUIREMENTS} 的键，或 `null`。
 */

/** 每个对象类型必须出现的字段组（每组内任一标签命中即可）。 */
export const REQUIREMENTS = Object.freeze({
  'master-outline': Object.freeze([
    Object.freeze(['核心问题', '核心目标']),
    Object.freeze(['阶段目标', '阶段']),
    Object.freeze(['完成条件']),
    Object.freeze(['终局代价', '代价']),
  ]),
  'plot-arc': Object.freeze([
    Object.freeze(['核心问题', '类型与核心目标', '核心目标']),
    Object.freeze(['阶段目标', '起点、当前阶段与阻力', '阶段']),
    Object.freeze(['代价', '代价与必要节点']),
    Object.freeze(['完成条件']),
  ]),
  character: Object.freeze([
    Object.freeze(['欲望', '核心欲望、底线、恐惧']),
    Object.freeze(['恐惧', '核心欲望、底线、恐惧']),
    Object.freeze(['能力', '能力、资源与限制']),
    Object.freeze(['限制', '能力、资源与限制']),
    Object.freeze(['愿意支付的代价']),
    Object.freeze(['拒绝支付的代价']),
    Object.freeze(['外貌', '外貌描写', '外貌与形象']),
    Object.freeze(['穿衣', '穿衣风格', '着装', '穿搭']),
  ]),
  'plot-tracking': Object.freeze([
    Object.freeze(['内容', '核心问题', '读者承诺']),
    Object.freeze(['建立位置', '首次出现']),
    Object.freeze(['兑现窗口', '揭示窗口', '回收窗口']),
    Object.freeze(['状态', '当前状态']),
    Object.freeze(['兑现证据', '兑现证据与代价']),
  ]),
  'reader-promise': Object.freeze([
    Object.freeze(['读者承诺', '内容']),
    Object.freeze(['建立位置']),
    Object.freeze(['兑现窗口']),
    Object.freeze(['状态', '当前状态']),
    Object.freeze(['兑现证据', '兑现证据与代价']),
  ]),
  'mystery-ledger': Object.freeze([
    Object.freeze(['核心问题']),
    Object.freeze(['已知']),
    Object.freeze(['未知']),
    Object.freeze(['线索']),
    Object.freeze(['揭示层级']),
    Object.freeze(['预计揭示窗口', '揭示窗口']),
    Object.freeze(['回收后新问题', '回收后果']),
    Object.freeze(['状态', '当前状态']),
  ]),
  mystery: Object.freeze([
    Object.freeze(['核心问题']),
    Object.freeze(['已知']),
    Object.freeze(['未知']),
    Object.freeze(['线索']),
    Object.freeze(['揭示层级']),
    Object.freeze(['预计揭示窗口', '揭示窗口']),
    Object.freeze(['回收后新问题', '回收后果']),
    Object.freeze(['状态', '当前状态']),
  ]),
  'progression-ledger': Object.freeze([
    Object.freeze(['门槛', '突破条件']),
    Object.freeze(['资源', '资源输入与准备时间']),
    Object.freeze(['代价', '风险、限制与失败代价']),
    Object.freeze(['限制', '风险、限制与失败代价']),
    Object.freeze(['证明场景']),
  ]),
  progression: Object.freeze([
    Object.freeze(['门槛', '获取门槛', '突破条件']),
    Object.freeze(['资源', '资源输入']),
    Object.freeze(['代价', '风险、限制与失败代价']),
    Object.freeze(['限制']),
    Object.freeze(['证明场景']),
  ]),
  'conflict-ledger': Object.freeze([
    Object.freeze(['参与方']),
    Object.freeze(['目标', '表面目标与隐藏目标']),
    Object.freeze(['约束', '已知信息、误判与约束']),
    Object.freeze(['反制', '策略与反制']),
    Object.freeze(['代价', '行动代价与不可逆后果']),
  ]),
  'multi-party-conflict': Object.freeze([
    Object.freeze(['参与方']),
    Object.freeze(['目标', '各方表面目标', '各方隐藏目标']),
    Object.freeze(['约束', '资源与约束', '信息差与误判']),
    Object.freeze(['反制', '对手反制']),
    Object.freeze(['代价', '不可逆代价']),
    Object.freeze(['独特优势']),
    Object.freeze(['脆弱点']),
    Object.freeze(['失败后的世界后果']),
  ]),
  'episode-ledger': Object.freeze([
    Object.freeze(['单元 ID', 'episode_id', '单元编号']),
    Object.freeze(['开场钩子', '钩子']),
    Object.freeze(['局部目标与阻力', '目标']),
    Object.freeze(['转折与新信息', '转折']),
    Object.freeze(['结果与代价', '结果', '代价']),
    Object.freeze(['持久状态变化', '状态变化', '关系变化']),
    Object.freeze(['事件回报', '回报']),
    Object.freeze(['主线接口与下一钩子', '下一钩子']),
  ]),
  'chapter-card': Object.freeze([
    Object.freeze(['chapter_id', '章节 ID', '章节编号']),
    Object.freeze(['开篇扰动']),
    Object.freeze(['即时目标']),
    Object.freeze(['对手动作']),
    Object.freeze(['主角选择']),
    Object.freeze(['结果与代价']),
    Object.freeze(['持久状态变化']),
    Object.freeze(['章末钩子']),
    Object.freeze(['因果承接']),
  ]),
  'foreshadowing-ledger': Object.freeze([
    Object.freeze(['首次出现']),
    Object.freeze(['强化']),
    Object.freeze(['真实含义']),
    Object.freeze(['回收', '预计回收区间与回收后果']),
    Object.freeze(['状态', '当前状态']),
  ]),
  'resource-loop': Object.freeze([
    Object.freeze(['资源名称']),
    Object.freeze(['来源']),
    Object.freeze(['流向与用途']),
    Object.freeze(['消耗方式']),
    Object.freeze(['稀缺性与价格']),
    Object.freeze(['控制者']),
    Object.freeze(['滥用后果']),
    Object.freeze(['叙事功能']),
  ]),
  'relationship-ledger': Object.freeze([
    Object.freeze(['参与方']),
    Object.freeze(['关系类型']),
    Object.freeze(['当前状态', '关系状态']),
    Object.freeze(['触发事件']),
    Object.freeze(['双方行动', '互惠行动']),
    Object.freeze(['边界与同意', '边界']),
    Object.freeze(['未结债务', '新债务']),
  ]),
  // ``下一卷钩子`` 必须收进这一组：``卷纲.md`` 要**同时**满足 ``volume-outline``
  // 与 ``volume-beats``（后者的标签就是 ``下一卷钩子``，见下一项）。
  // 早先这一组只认 ``下一卷入口``，于是照 ``REQUIREMENTS`` 写的卷纲会被
  // ``audit_volume`` 打回"缺少：下一卷钩子"——同一件事两个正名，作者两头挨打。
  'volume-outline': Object.freeze([
    Object.freeze(['卷目标', '卷目标与读者承诺']),
    Object.freeze(['中段转折', '卷中转折']),
    Object.freeze(['卷末高潮', '卷末高潮、代价与下一卷入口']),
    Object.freeze(['下一卷入口', '下一卷钩子', '卷末高潮、代价与下一卷入口']),
  ]),
  'volume-beats': Object.freeze([
    Object.freeze(['卷级承诺']),
    Object.freeze(['阶段目标']),
    Object.freeze(['起点状态', '卷起点状态', '卷开始状态']),
    Object.freeze(['主线覆盖', '覆盖主线', '关联剧情线']),
    Object.freeze(['中段转折']),
    Object.freeze(['卷末高潮']),
    Object.freeze(['卷级代价', '升级与代价', '回报代价']),
    Object.freeze(['兑现后的新债务', '新债务', '卷末新债务']),
    Object.freeze(['下一卷钩子']),
  ]),
})

/**
 * 这些是初始化时保留的规划入口，不代表规划结构已经完整。
 * 使用固定的路径、类型和声明白名单，避免把任意短正文误判为空草案。
 *
 * 键是 ``相对路径\u0000类型``（Python 侧的 ``(path, type)`` 元组键）。
 * @type {Map<string, Set<string>>}
 */
export const EMPTY_DRAFT_ENTRYPOINTS = new Map([
  [entrypointKey('plot/总纲.md', 'master-outline'), new Set([
    '当前源文件为空，尚无已确认的整书主线。新增内容时区分已确认、待决定与可选提案。',
  ])],
  [entrypointKey('plot/读者承诺与谜团.md', 'plot-tracking'), new Set([
    '当前尚无已确认条目。每条承诺或谜团应记录首次计划出现、阶段性回报、回收条件和关联实体 ID。',
  ])],
  [entrypointKey('volumes/volume-01/卷纲.md', 'volume-outline'), new Set([
    '源文件目前为空。后续填写卷目标、读者承诺、起点、主要阻力、阶段节拍、卷末高潮、代价和下一卷入口。',
  ])],
  [entrypointKey('volumes/volume-01/阶段节拍.md', 'volume-beats'), new Set([
    '尚无已确认节拍；新增阶段时记录目标、阻力、持久变化、阶段回报和未决问题。',
  ])],
])

/**
 * ``EMPTY_DRAFT_ENTRYPOINTS`` 的元组键编码。
 * @param {string} relative - story-bible 相对路径。
 * @param {string} type - 对象 `type`。
 * @returns {string} 复合键。
 */
function entrypointKey(relative, type) {
  return `${relative}\u0000${type}`
}

/** 账本型对象类型。 */
export const LEDGER_TYPES = new Set([
  'reader-promise',
  'mystery-ledger',
  'mystery',
  'progression-ledger',
  'progression',
  'conflict-ledger',
  'multi-party-conflict',
  'episode-ledger',
  'chapter-card',
  'foreshadowing-ledger',
  'resource-loop',
  'relationship-ledger',
])

/** 账本型对象各自的身份字段（正文或 frontmatter 里必须出现）。 */
export const LEDGER_ID_FIELDS = Object.freeze({
  'reader-promise': 'promise_id',
  'mystery-ledger': 'mystery_id',
  mystery: 'mystery_id',
  'progression-ledger': 'progression_id',
  progression: 'progression_id',
  'conflict-ledger': 'conflict_id',
  'multi-party-conflict': 'conflict_id',
  'episode-ledger': 'episode_id',
  'chapter-card': 'chapter_id',
  'foreshadowing-ledger': 'foreshadowing_id',
  'resource-loop': 'resource_id',
  'relationship-ledger': 'relationship_id',
})

/** 身份字段**必需**（缺失即报 `NARRATIVE_LEDGER_ID_MISSING`）的账本类型。 */
export const REQUIRED_LEDGER_ID_FIELDS = new Set([
  'reader-promise',
  'mystery-ledger',
  'mystery',
  'progression-ledger',
  'progression',
  'episode-ledger',
  'chapter-card',
  'relationship-ledger',
])

/** frontmatter 枚举字段 → 允许取值。 */
export const ENUM_FIELDS = Object.freeze({
  ledger_status: new Set(['seeded', 'active', 'revealed', 'paid', 'deferred', 'cancelled']),
  promise_status: new Set(['seeded', 'active', 'revealed', 'paid', 'deferred', 'cancelled']),
  mystery_status: new Set(['seeded', 'active', 'revealed', 'paid', 'deferred', 'cancelled']),
  progression_status: new Set(['seeded', 'active', 'revealed', 'paid', 'deferred', 'cancelled']),
  conflict_status: new Set(['seeded', 'active', 'revealed', 'paid', 'deferred', 'cancelled']),
  episode_status: new Set(['seeded', 'active', 'revealed', 'paid', 'deferred', 'cancelled']),
  reveal_status: new Set(['seeded', 'active', 'revealed', 'paid', 'deferred', 'cancelled']),
  foreshadowing_status: new Set(['planned', 'planted', 'reinforced', 'suspected', 'revealed', 'paid_off', 'abandoned', 'invalidated']),
  reader_knowledge: new Set(['author', 'character', 'reader']),
  character_knowledge: new Set(['author', 'character', 'reader']),
  information_visibility: new Set(['author', 'character', 'reader']),
  visibility: new Set(['author', 'character', 'reader']),
  event_reward: new Set(['recognition', 'discovery', 'victory', 'sacrifice', 'reunion', 'revenge', 'intimacy']),
})

/** 正文标签 → 枚举字段名。 */
export const BODY_ENUM_FIELDS = Object.freeze({
  状态: 'ledger_status',
  当前状态: 'ledger_status',
  current_status: 'ledger_status',
  mystery_status: 'mystery_status',
  揭示状态: 'ledger_status',
  伏笔状态: 'foreshadowing_status',
  foreshadowing_status: 'foreshadowing_status',
  信息可见度: 'information_visibility',
  可见度: 'information_visibility',
  visibility: 'information_visibility',
  information_visibility: 'information_visibility',
  事件回报: 'event_reward',
  event_payoff: 'event_reward',
})

// 机制剖面是显式选择的“审计开关”。未声明剖面时不增加任何新告警，
// 以保持旧 Story Bible 的兼容性；声明后仅对相关对象给出可解释缺口。

/** 已登记的机制剖面。 */
export const MECHANISM_PROFILES = new Set([
  'resource-economy',
  'public-milestone',
  'contingency-strategy',
  'epistemic-mystery',
  'relationship-serial',
  'romance-network',
  'cultivation-romance',
  'public-romance-milestone',
])

/** 别名 → 规范剖面名（下划线与连字符两种写法都收）。 */
export const MECHANISM_PROFILE_ALIASES = Object.freeze({
  scarcity_compound_survival: 'resource-economy',
  'scarcity-compound-survival': 'resource-economy',
  public_proof_countdown: 'public-milestone',
  'public-proof-countdown': 'public-milestone',
  adversarial_identity_mystery: 'contingency-strategy',
  'adversarial-identity-mystery': 'contingency-strategy',
  relationship_network_serial: 'relationship-serial',
  'relationship-network-serial': 'relationship-serial',
  cultivation_romance: 'cultivation-romance',
  public_romance_milestone: 'public-romance-milestone',
})

/**
 * 剖面 → 对象类型 → 必需字段组。
 * @type {Record<string, Record<string, string[][]>>}
 */
export const MECHANISM_REQUIREMENTS = Object.freeze({
  'resource-economy': Object.freeze({
    progression: Object.freeze([
      Object.freeze(['准备时间', '资源输入与准备时间']),
      Object.freeze(['失败模式', '风险、限制与失败代价']),
      Object.freeze(['维护成本']),
    ]),
    'progression-ledger': Object.freeze([
      Object.freeze(['准备时间', '资源输入与准备时间']),
      Object.freeze(['失败模式', '风险、限制与失败代价']),
      Object.freeze(['维护成本']),
    ]),
    'resource-loop': Object.freeze([
      Object.freeze(['来源', '来源 / 生产端']),
      Object.freeze(['消耗方式', '消耗方式 / 消耗端']),
      Object.freeze(['转换损耗']),
      Object.freeze(['恢复或再生周期']),
      Object.freeze(['替代品', '替代品及其代价']),
    ]),
  }),
  'public-milestone': Object.freeze({
    'episode-ledger': Object.freeze([
      Object.freeze(['公开里程碑', '阶段性公开目标']),
      Object.freeze(['社会证明', '可见声望、资格与责任变化']),
      Object.freeze(['事件回报', '回报']),
    ]),
    'volume-beats': Object.freeze([
      Object.freeze(['公开里程碑', '阶段性公开目标']),
      Object.freeze(['社会证明', '可见声望、资格与责任变化']),
    ]),
  }),
  'contingency-strategy': Object.freeze({
    'conflict-ledger': Object.freeze([
      Object.freeze(['对手主动计划', '对手反制']),
      Object.freeze(['备选方案', '退路']),
      Object.freeze(['反制窗口']),
    ]),
    'multi-party-conflict': Object.freeze([
      Object.freeze(['对手主动性', '对手反制']),
      Object.freeze(['备选方案', '退路']),
      Object.freeze(['反制窗口']),
    ]),
  }),
  'epistemic-mystery': Object.freeze({
    mystery: Object.freeze([
      Object.freeze(['错误假设', '误判']),
      Object.freeze(['揭示影响']),
      Object.freeze(['新义务']),
      Object.freeze(['知识代价', '信息代价']),
    ]),
    'mystery-ledger': Object.freeze([
      Object.freeze(['错误假设', '误判']),
      Object.freeze(['揭示影响']),
      Object.freeze(['新义务']),
      Object.freeze(['知识代价', '信息代价']),
    ]),
  }),
  'relationship-serial': Object.freeze({
    'episode-ledger': Object.freeze([
      Object.freeze(['关系边变化', '关系变化']),
      Object.freeze(['主回报', '事件回报']),
      Object.freeze(['回报支付的代价', '结果与代价']),
    ]),
    'reader-promise': Object.freeze([
      Object.freeze(['首次短回报窗口', '兑现窗口']),
      Object.freeze(['承诺龄期']),
      Object.freeze(['回报后的升级或新债务', '风险与偏移']),
    ]),
    'relationship-ledger': Object.freeze([
      Object.freeze(['双方行动', '互惠行动']),
      Object.freeze(['边界与同意', '边界']),
      Object.freeze(['未结债务', '新债务']),
    ]),
  }),
  'romance-network': Object.freeze({
    'relationship-ledger': Object.freeze([
      Object.freeze(['双方行动', '互惠行动']),
      Object.freeze(['边界与同意', '边界']),
      Object.freeze(['未结债务', '新债务']),
      Object.freeze(['独立目标', '独立目标与主线无关的目标', 'independent_objectives']),
      Object.freeze(['双方选择', '互惠选择', 'mutual_choice']),
      Object.freeze(['关系合同', '新关系合同', 'relationship_contract']),
      Object.freeze(['公开关系状态', 'public_relationship_state']),
      Object.freeze(['私密关系状态', 'private_relationship_state']),
      Object.freeze(['权力/资源不对称', '权力差', 'power_asymmetry']),
      Object.freeze(['冲突后的修复/退出路径', '退出或修复路径', 'exit_or_repair_path']),
      Object.freeze(['关系之外主体性', '非恋爱主体性', 'nonromantic_validity']),
      Object.freeze(['下次压力测试', '压力测试', 'next_pressure_test']),
      Object.freeze(['关系场域', '场域分布', 'relationship_fields']),
      Object.freeze(['暧昧信息差', 'ambiguity_information_gap']),
      Object.freeze(['暧昧期限', '重定义窗口', 'redefinition_window']),
    ]),
    'episode-ledger': Object.freeze([
      Object.freeze(['关系边 ID', 'relationship_edge_id']),
      Object.freeze(['双方选择', '参与者选择', 'participant_choices']),
      Object.freeze(['亲密回报代价', '亲密代价', 'intimacy_reward_cost']),
      Object.freeze(['关系场域', 'relationship_field']),
      Object.freeze(['关系回报层级', 'payoff_tier']),
      Object.freeze(['关系回报后的持久变化', '亲密回报后的状态变化', 'payoff_state_delta']),
    ]),
    'volume-beats': Object.freeze([
      Object.freeze(['核心关系边', 'relationship_edges']),
      Object.freeze(['关系回报节拍', '阶段性关系回报', 'relationship_payoff_beats']),
      Object.freeze(['暧昧清算点', '重定义窗口', 'ambiguity_resolution_window']),
      Object.freeze(['场域迁移与关系桥接', '关系桥接', 'field_shift_bridge']),
      Object.freeze(['卷末关系新责任', '新责任', 'relationship_new_obligation']),
    ]),
  }),
  'cultivation-romance': Object.freeze({
    'relationship-ledger': Object.freeze([
      Object.freeze(['独立目标', 'independent_objectives']),
      Object.freeze(['境界差', '修炼差', 'cultivation_gap']),
      Object.freeze(['分离原因', '分离压力', 'absence_stress']),
      Object.freeze(['重逢成本', 'reunion_cost']),
      Object.freeze(['重逢后重签', '重新确认', 'recontract_required']),
    ]),
    'progression-ledger': Object.freeze([
      Object.freeze(['关系改变的成长路线', 'route_changed_by_relation']),
      Object.freeze(['为关系支付的代价', 'advancement_cost']),
    ]),
  }),
  'public-romance-milestone': Object.freeze({
    'reader-promise': Object.freeze([
      Object.freeze(['公开承诺', 'public_commitment']),
      Object.freeze(['截止窗口', 'deadline']),
      Object.freeze(['见证者', 'witnesses']),
      Object.freeze(['兑现后的新责任', 'new_obligation']),
    ]),
    'episode-ledger': Object.freeze([
      Object.freeze(['公开承诺', 'public_commitment']),
      Object.freeze(['社会证明', 'social_proof']),
      Object.freeze(['回报支付的代价', 'payoff_cost']),
    ]),
    'volume-beats': Object.freeze([
      Object.freeze(['公开承诺', 'public_commitment']),
      Object.freeze(['截止窗口', 'deadline']),
      Object.freeze(['见证者', 'witnesses']),
      Object.freeze(['社会证明', 'social_proof']),
    ]),
  }),
})

/** 额外参与引用一致性检查的 frontmatter 字段。 */
export const REFERENCE_FIELDS = new Set(['depends_on'])

/** 正文里出现的稳定 ID 词形（前后不得紧邻字母/数字/汉字）。 */
export const ID_TOKEN_RE = /(?<![A-Za-z0-9\u4e00-\u9fff])(?:SB|WB|CHAR|FAC|LOC|ITEM|ARC|VOL)-[A-Z0-9\u4e00-\u9fff]+(?:-[A-Z0-9\u4e00-\u9fff]+)*(?![A-Za-z0-9\u4e00-\u9fff])/g

/**
 * 持久状态变化相关的正文标签（用于单元节奏停滞检测）。
 * @type {Set<string>}
 */
export const STATE_FIELDS = new Set([
  '关系变化', '状态变化', '资源变化', '信息变化', '阵营变化', '风险变化', '责任变化',
])

/**
 * Python `str.isspace()` 认的空白字符集，与 `re` 的 `\s`（str 模式）同集。
 *
 * 必须显式写出：JS 的 `\s` 额外匹配 `U+FEFF`（Python 不匹配），又缺少
 * `U+001C`–`U+001F` 与 `U+0085`（Python 匹配）。
 * @type {string}
 */
export const PY_SPACE_CLASS = '\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000'

/** Python `str.strip()`（无参数）。 */
const PY_STRIP_RE = new RegExp(`^[${PY_SPACE_CLASS}]+|[${PY_SPACE_CLASS}]+$`, 'g')

/** Python `str.splitlines()` 的行边界。 */
const PY_LINE_BREAK_RE = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/

// 行级规范化用的三个模式：原来每次都走 re.sub(字符串模式) → 每次都要查 re 缓存并重新取模式，
// 一个文档的每个字段组都要把整篇正文重扫一遍。预编译后只查一次模式对象。

/** `^#{1,6}\s*` */
const HEADING_MARK_RE = new RegExp(`^#{1,6}[${PY_SPACE_CLASS}]*`)

/** `^[-*]\s*` */
const BULLET_MARK_RE = new RegExp(`^[-*][${PY_SPACE_CLASS}]*`)

/** `^([^:：]+?)\s*[:：]\s*(.*?)\s*$` */
const FIELD_LINE_RE = new RegExp(`^([^:：]+?)[${PY_SPACE_CLASS}]*[:：][${PY_SPACE_CLASS}]*(.*?)[${PY_SPACE_CLASS}]*$`)

/** `^#\s+` */
const H1_RE = new RegExp(`^#[${PY_SPACE_CLASS}]+`)

/** `lru_cache` 的容量，与源实现的 `maxsize=16` 一致。 */
const CACHE_MAXSIZE = 16

/**
 * Python `str.strip()`（无参数）。
 * @param {unknown} value - 待去空白的值。
 * @returns {string} 去掉两端 Python 空白后的文本。
 */
function pyStrip(value) {
  return String(value).replace(PY_STRIP_RE, '')
}

/**
 * Python `str.splitlines()`：末尾的断行不产出空元素。
 * @param {string} value - 待切分的文本。
 * @returns {string[]} 行列表（不含行终止符）。
 */
function pySplitLines(value) {
  const lines = String(value).split(PY_LINE_BREAK_RE)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * Python `str.strip(chars)`：只去掉两端出现在字符集里的字符。
 * @param {string} value - 待裁剪文本。
 * @param {string} chars - 可去掉的字符集合。
 * @returns {string} 裁剪结果。
 */
function stripChars(value, chars) {
  let start = 0
  let end = value.length
  while (start < end && chars.includes(value[start])) start += 1
  while (end > start && chars.includes(value[end - 1])) end -= 1
  return value.slice(start, end)
}

/**
 * Python `repr()` 的等价文本，用于诊断文案里的取值回显。
 * @param {unknown} value - 值。
 * @returns {string} repr 文本。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') {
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
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (typeof value === 'object') {
    const body = Object.entries(value).map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`)
    return `{${body.join(', ')}}`
  }
  return String(value)
}

/**
 * Python `str()` 的等价文本（`None` 渲染成 `None`，容器复用 {@link pyRepr}）。
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return String(value)
  return pyRepr(value)
}

/**
 * Python `dict.get(key, default)`：只有**键不存在**时才用默认值。
 * @param {Record<string, any>} mapping - 映射。
 * @param {string} key - 键。
 * @param {any} fallback - 缺键时的默认值。
 * @returns {any} 取到的值。
 */
function getOr(mapping, key, fallback) {
  return Object.hasOwn(mapping, key) ? mapping[key] : fallback
}

/**
 * Python `dict.get(key)`：**只看自有键**，不落进 `Object.prototype`。
 *
 * 键来自 frontmatter，`__proto__` / `constructor` 这类键在普通对象字面量上会命中原型，
 * 拿到函数或原型对象再继续用（`.filter`、`.has`）会抛 `TypeError`。
 * @param {Record<string, any>} mapping - 映射。
 * @param {string} key - 键。
 * @returns {any} 取到的值，或 `undefined`。
 */
function dictGet(mapping, key) {
  return Object.hasOwn(mapping, key) ? mapping[key] : undefined
}

/**
 * 值是否是 Python 意义上的 `dict`（排除数组与 `null`）。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否是映射。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Python `option.join('/')`：字段组的可选标签合成为一行展示文本。
 * @param {readonly string[]} options - 标签组。
 * @returns {string} `/` 连接的标签。
 */
function fieldLabel(options) {
  return options.join('/')
}

/** `_candidate_lines` 的 `lru_cache(maxsize=16)`。 */
const candidateCache = new Map()

/**
 * 取字符串的**首个码点**（Python 用码点索引，JS 的 `[0]` 只给 UTF-16 码元）。
 * @param {string} value - 非空字符串。
 * @returns {string} 首个码点。
 */
function firstCodePoint(value) {
  return String.fromCodePoint(value.codePointAt(0))
}

/**
 * 正文行的规范化结果（去掉标题与列表标记），同一份文本只算一次。
 *
 * ``hasField`` 会按文档里的字段组被调用十几次，每次都对全文重新 split + 替换，
 * 实测这是叙事审计里最大的单项开销。缓存的键是文本本身，文档循环里传的又是同一个
 * 字符串，因此命中后只剩一次字典查找。
 *
 * @param {string} text - 文件全文。
 * @returns {string[]} 规范化后的行（与源实现一样是元组语义的只读列表）。
 */
function candidateLines(text) {
  const cached = candidateCache.get(text)
  if (cached !== undefined) {
    candidateCache.delete(text)
    candidateCache.set(text, cached)
    return cached
  }
  const lines = pySplitLines(text).map((line) =>
    pyStrip(line).replace(HEADING_MARK_RE, '').replace(BULLET_MARK_RE, ''))
  candidateCache.set(text, lines)
  if (candidateCache.size > CACHE_MAXSIZE) {
    candidateCache.delete(candidateCache.keys().next().value)
  }
  return lines
}

/** `_line_index` 的 `lru_cache(maxsize=16)`。 */
const lineIndexCache = new Map()

/**
 * 按首字符分桶的候选行索引。
 *
 * ``hasField`` 判定的是 ``候选行 == 选项`` 或 ``候选行.startsWith(选项)``——两种情况
 * 都要求首字符相同，所以按首字符分桶**不改变结果**，但把每次调用的全行扫描
 * （实测每文档每次约 60 行、单次审计 77 万次 startsWith）压到只扫同首字符的那几行。
 *
 * @param {string} text - 文件全文。
 * @returns {Map<string, string[]>} 首码点 → 该桶里的候选行。
 */
function lineIndex(text) {
  const cached = lineIndexCache.get(text)
  if (cached !== undefined) {
    lineIndexCache.delete(text)
    lineIndexCache.set(text, cached)
    return cached
  }
  const buckets = new Map()
  for (const candidate of candidateLines(text)) {
    if (!candidate) continue
    const key = firstCodePoint(candidate)
    const bucket = buckets.get(key)
    if (bucket === undefined) buckets.set(key, [candidate])
    else bucket.push(candidate)
  }
  lineIndexCache.set(text, buckets)
  if (lineIndexCache.size > CACHE_MAXSIZE) {
    lineIndexCache.delete(lineIndexCache.keys().next().value)
  }
  return buckets
}

/**
 * 正文里是否出现了某个字段组的任一标签（等值或前缀匹配）。
 *
 * @param {string} text - 文件全文。
 * @param {readonly string[]} options - 标签组；空标签被跳过。
 * @param {{lines?: string[]|null, index?: Map<string, string[]>|null}} [context] - 可选的
 *   预取索引；`index` 命中时省掉一次全行分桶。`lines` 与源实现一样**未被使用**
 *   （Python 侧该关键字参数同样是死参数），保留是为了签名一致。
 * @returns {boolean} 是否命中任一步标签。
 */
export function hasField(text, options, context = {}) {
  const buckets = context.index ?? lineIndex(text)
  for (const option of options) {
    if (!option) continue
    for (const candidate of buckets.get(firstCodePoint(option)) ?? []) {
      if (candidate === option || candidate.startsWith(option)) return true
    }
  }
  return false
}

/**
 * 检查正文键值是否包含指定词，兼容中英文冒号与 Markdown 列表。
 *
 * @param {string} text - 文件全文。
 * @param {readonly string[]} labels - 键名候选（去空白后大小写不敏感）。
 * @param {readonly string[]} needles - 值里必须出现的词（大小写不敏感）。
 * @returns {boolean} 是否命中。
 */
export function fieldValueContains(text, labels, needles) {
  const wanted = needles.map((item) => item.toLowerCase())
  for (const [key, value] of bodyFields(text)) {
    if (labels.some((label) => pyStrip(key).toLowerCase() === label.toLowerCase())) {
      const candidate = value.toLowerCase()
      if (wanted.some((token) => candidate.includes(token))) return true
    }
  }
  return false
}

/**
 * 从 frontmatter 里挑出身份/引用型字段。
 * @param {Record<string, any>} metadata - frontmatter。
 * @returns {Array<[string, string, boolean]>} `[键, 值文本, 是否多值]` 列表，按字段出现顺序。
 */
export function metadataIds(metadata) {
  const values = []
  for (const [key, value] of Object.entries(metadata)) {
    if (key === 'id' || key.endsWith('_id')) {
      values.push([key, typeof value === 'string' ? value : pyStr(value), false])
    } else if (key.endsWith('_ids')) {
      if (Array.isArray(value)) {
        for (const item of value) values.push([key, pyStr(item), true])
      } else {
        values.push([key, pyStr(value), true])
      }
    } else if (REFERENCE_FIELDS.has(key)) {
      if (Array.isArray(value)) {
        for (const item of value) values.push([key, pyStr(item), true])
      } else {
        values.push([key, pyStr(value), true])
      }
    }
  }
  return values
}

/**
 * 把一个枚举字段的取值拆成待校验的片段。
 * @param {any} value - frontmatter 或正文里的原始取值。
 * @returns {string[]} 去空白后的片段（空片段被丢弃）。
 */
export function enumValues(value) {
  if (Array.isArray(value)) {
    return value.map((item) => pyStrip(pyStr(item))).filter((item) => item)
  }
  if (typeof value !== 'string') return [pyStrip(pyStr(value))]
  return value.split(/[,/|]/).map((item) => pyStrip(item)).filter((item) => item)
}

/**
 * 正文标签的规范化形式。
 * @param {string} label - 原始标签。
 * @returns {string} 去掉反引号/方括号、小写化、空格换成下划线后的标签。
 */
export function normaliseLabel(label) {
  return stripChars(pyStrip(label), '`[]').toLowerCase().replace(/ /g, '_')
}

/** `_body_fields_cached` 的 `lru_cache(maxsize=16)`。 */
const bodyFieldsCache = new Map()

/**
 * ``bodyFields`` 的缓存版本（同一份文本只解析一次）。
 * @param {string} text - 文件全文。
 * @returns {Array<[string, string]>} `[键, 值]` 列表（frontmatter 区段被跳过）。
 */
export function bodyFieldsCached(text) {
  const cached = bodyFieldsCache.get(text)
  if (cached !== undefined) {
    bodyFieldsCache.delete(text)
    bodyFieldsCache.set(text, cached)
    return cached
  }
  const lines = pySplitLines(text)
  let inFrontmatter = lines.length > 0 && pyStrip(lines[0]) === '---'
  const found = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (inFrontmatter) {
      if (index > 0 && pyStrip(line) === '---') inFrontmatter = false
      continue
    }
    const candidate = pyStrip(line).replace(HEADING_MARK_RE, '').replace(BULLET_MARK_RE, '')
    const match = FIELD_LINE_RE.exec(candidate)
    if (match !== null) {
      found.push([stripChars(pyStrip(match[1]), ' `*'), pyStrip(match[2])])
    }
  }
  bodyFieldsCache.set(text, found)
  if (bodyFieldsCache.size > CACHE_MAXSIZE) {
    bodyFieldsCache.delete(bodyFieldsCache.keys().next().value)
  }
  return found
}

/**
 * 逐条产出正文键值对（`key: value` 或 `key：value`，兼容 Markdown 列表前缀）。
 * @param {string} text - 文件全文。
 * @returns {Array<[string, string]>} `[键, 值]` 列表。
 */
export function bodyFields(text) {
  return bodyFieldsCached(text)
}

/**
 * 保留正文内容，仅移除 frontmatter、空行和 Markdown 标题标记。
 * @param {string} text - 文件全文。
 * @returns {string} 规范化后的正文（`\n` 连接，无首尾空行）。
 */
export function normaliseEmptyDraftBody(text) {
  const lines = pySplitLines(text)
  let inFrontmatter = lines.length > 0 && pyStrip(lines[0]) === '---'
  const body = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (inFrontmatter) {
      if (index > 0 && pyStrip(line) === '---') inFrontmatter = false
      continue
    }
    const raw = pyStrip(line)
    if (body.length === 0 && H1_RE.test(raw)) continue
    const candidate = pyStrip(raw.replace(HEADING_MARK_RE, ''))
    if (candidate) body.push(candidate)
  }
  return body.join('\n')
}

/**
 * 该文档是否是一个"明确的空规划入口"。
 * @param {string} relative - story-bible 相对路径。
 * @param {Record<string, any>} metadata - frontmatter。
 * @param {string} text - 文件全文。
 * @returns {boolean} 命中白名单且正文与声明白名单逐字符相等时为 true。
 */
export function isEmptyDraftEntrypoint(relative, metadata, text) {
  if (getOr(metadata, 'status', '') !== 'draft') return false
  const type = pyStr(getOr(metadata, 'type', ''))
  const allowedBodies = EMPTY_DRAFT_ENTRYPOINTS.get(entrypointKey(relative, type))
  if (allowedBodies === undefined) return false
  return allowedBodies.has(normaliseEmptyDraftBody(text))
}

/**
 * 校验 frontmatter 的身份、状态、来源、账本身份字段、引用与枚举。
 *
 * @param {string} relative - story-bible 相对路径（作为诊断的 `path`）。
 * @param {Record<string, any>} metadata - frontmatter。
 * @param {Set<string>} [bodyFieldLabels] - 正文里出现过的原始标签集合。
 * @returns {Issue[]} 发现（全部为 `warning`，不阻断）。
 */
export function validateMetadata(relative, metadata, bodyFieldLabels = new Set()) {
  const issues = []
  const itemType = pyStr(getOr(metadata, 'type', ''))
  const itemId = getOr(metadata, 'id', '')
  if (typeof itemId !== 'string' || !isValidId(itemId)) {
    issues.push(issue('NARRATIVE_ID_INVALID', relative, `对象 ID 非法或缺失：${pyRepr(itemId)}`, 'warning'))
  }

  if (!VALID_TYPES.has(itemType)) {
    issues.push(issue('NARRATIVE_TYPE_INVALID', relative, `对象 type 未登记：${itemType || '<空>'}`, 'warning'))
  }
  const status = getOr(metadata, 'status', '')
  if (typeof status !== 'string' || !VALID_STATUSES.has(status)) {
    issues.push(issue('NARRATIVE_STATUS_INVALID', relative, `对象 status 未登记：${pyRepr(status)}`, 'warning'))
  }
  if (status === 'confirmed' || status === 'needs-review' || status === 'deprecated') {
    const source = getOr(metadata, 'source', undefined)
    const evidence = getOr(metadata, 'evidence', undefined)
    const evidenceSource = isMapping(evidence) ? evidence.source : ''
    const hasSource = typeof source === 'string' && pyStrip(source) !== ''
    const hasEvidence = typeof evidenceSource === 'string' && pyStrip(evidenceSource) !== ''
    if (!hasSource && !hasEvidence) {
      issues.push(issue('NARRATIVE_SOURCE_MISSING', relative, '已确认或需复核的叙事对象必须提供 source 或 evidence.source', 'warning'))
    }
  }

  const identityField = dictGet(LEDGER_ID_FIELDS, itemType)
  if (
    REQUIRED_LEDGER_ID_FIELDS.has(itemType)
    && !Object.hasOwn(metadata, identityField)
    && !bodyFieldLabels.has(identityField)
  ) {
    issues.push(issue('NARRATIVE_LEDGER_ID_MISSING', relative, `账本缺少 ${identityField}`, 'warning'))
  }

  for (const [key, value, isMany] of metadataIds(metadata)) {
    if (key === 'id') continue
    if (key === identityField) {
      if (!isValidId(value)) {
        issues.push(issue('NARRATIVE_LEDGER_ID_INVALID', relative, `${key} 不是稳定 ID：${pyRepr(value)}`, 'warning'))
      }
      continue
    }
    if (isMany && !Array.isArray(getOr(metadata, key, undefined))) {
      issues.push(issue('NARRATIVE_REFERENCE_ID_INVALID', relative, `${key} 必须是 ID 数组`, 'warning'))
    }
    if (!isValidId(value)) {
      issues.push(issue('NARRATIVE_REFERENCE_ID_INVALID', relative, `${key} 包含非法 ID：${pyRepr(value)}`, 'warning'))
    }
    if (isMany && Array.isArray(getOr(metadata, key, undefined))) {
      const values = metadata[key].map((item) => pyStr(item))
      if (values.length !== new Set(values).size) {
        issues.push(issue('NARRATIVE_REFERENCE_DUPLICATE', relative, `${key} 包含重复 ID`, 'warning'))
      }
    }
  }

  for (const [key, allowed] of Object.entries(ENUM_FIELDS)) {
    if (!Object.hasOwn(metadata, key)) continue
    const invalid = enumValues(metadata[key]).filter((value) => !allowed.has(value))
    if (invalid.length > 0) {
      issues.push(issue('NARRATIVE_ENUM_INVALID', relative, `${key} 包含未登记枚举：${invalid.join('、')}`, 'warning'))
    }
  }
  return issues
}

/**
 * 校验正文里的枚举字段（`状态`、`visibility`、`事件回报` 等）。
 *
 * @param {string} relative - story-bible 相对路径。
 * @param {string} text - 文件全文。
 * @param {string} itemType - 对象 `type`。
 * @returns {Issue[]} 发现；账本型对象会额外产出一条 `NARRATIVE_LEDGER_ENUM_INVALID`。
 */
export function validateBodyEnums(relative, text, itemType) {
  const issues = []
  for (const [key, value] of bodyFields(text)) {
    let enumKey = dictGet(BODY_ENUM_FIELDS, key) || dictGet(BODY_ENUM_FIELDS, normaliseLabel(key))
    if (!enumKey) continue
    if (enumKey === 'ledger_status' && itemType === 'foreshadowing-ledger') {
      enumKey = 'foreshadowing_status'
    }
    const allowed = dictGet(ENUM_FIELDS, enumKey)
    const invalid = enumValues(value).filter((item) => !allowed.has(item))
    if (invalid.length > 0) {
      issues.push(issue('NARRATIVE_ENUM_INVALID', relative, `${key} 包含未登记枚举：${invalid.join('、')}；仅供人工复核`, 'warning'))
      if (LEDGER_TYPES.has(itemType)) {
        issues.push(issue('NARRATIVE_LEDGER_ENUM_INVALID', relative, `${key} 包含未登记账本枚举：${invalid.join('、')}；仅供人工复核`, 'warning'))
      }
    }
  }
  return issues
}

/**
 * 校验 frontmatter 里的引用是否指向已登记对象。
 *
 * @param {string} relative - story-bible 相对路径。
 * @param {Record<string, any>} metadata - frontmatter。
 * @param {Set<string>} knownIds - 全库已登记的 ID 集合。
 * @returns {Issue[]} 发现。
 */
export function validateReferences(relative, metadata, knownIds) {
  const issues = []
  const identityField = dictGet(LEDGER_ID_FIELDS, pyStr(getOr(metadata, 'type', '')))
  for (const [key, value] of metadataIds(metadata)) {
    if (key === 'id' || key === identityField) continue
    if (isValidId(value) && !knownIds.has(value)) {
      issues.push(issue('NARRATIVE_REFERENCE_MISSING', relative, `${key} 引用未登记对象：${value}`, 'warning'))
      if (key.endsWith('_ids')) {
        issues.push(issue('NARRATIVE_LEDGER_ID_UNRESOLVED', relative, `${key} 引用未登记账本对象：${value}；仅供人工复核`, 'warning'))
      }
    }
  }
  return issues
}

/**
 * 校验正文里以 `_id` / `_ids` 结尾的字段。
 *
 * @param {string} relative - story-bible 相对路径。
 * @param {string} text - 文件全文。
 * @param {Set<string>} knownIds - 全库已登记的 ID 集合。
 * @returns {Issue[]} 发现。
 */
export function validateBodyReferences(relative, text, knownIds) {
  const issues = []
  for (const [key, value] of bodyFields(text)) {
    const label = normaliseLabel(key)
    if (!label.endsWith('_id') && !label.endsWith('_ids')) continue
    const tokens = value.match(ID_TOKEN_RE) ?? []
    if (tokens.length === 0) {
      issues.push(issue('NARRATIVE_REFERENCE_ID_INVALID', relative, `${key} 不是有效的 ID 引用：${value || '<空>'}`, 'warning'))
      continue
    }
    for (const token of tokens) {
      if (!isValidId(token)) {
        issues.push(issue('NARRATIVE_REFERENCE_ID_INVALID', relative, `${key} 包含非法 ID：${token}`, 'warning'))
      } else if (!knownIds.has(token)) {
        issues.push(issue('NARRATIVE_REFERENCE_MISSING', relative, `${key} 引用未登记对象：${token}`, 'warning'))
        if (label.endsWith('_ids')) {
          issues.push(issue('NARRATIVE_LEDGER_ID_UNRESOLVED', relative, `${key} 引用未登记账本对象：${token}；仅供人工复核`, 'warning'))
        }
      }
    }
  }
  return issues
}

/**
 * 校验账本身份字段在正文里是否恰好给出一个稳定 ID。
 *
 * @param {string} relative - story-bible 相对路径。
 * @param {string} text - 文件全文。
 * @param {string} itemType - 对象 `type`。
 * @param {Set<string>} _knownIds - 全库已登记的 ID 集合；**源实现未使用**，保留以对齐签名。
 * @returns {Issue[]} 发现。
 */
export function validateBodyLedgerIdentifiers(relative, text, itemType, _knownIds) {
  const issues = []
  const identityField = dictGet(LEDGER_ID_FIELDS, itemType)
  if (!identityField) return issues
  for (const [key, value] of bodyFields(text)) {
    if (key !== identityField) continue
    const tokens = value.match(ID_TOKEN_RE) ?? []
    if (tokens.length !== 1 || !isValidId(tokens[0])) {
      issues.push(issue('NARRATIVE_LEDGER_ID_INVALID', relative, `${key} 不是稳定 ID：${pyRepr(value)}`, 'warning'))
    }
  }
  return issues
}

/**
 * 产出 `[绝对路径, story-bible 相对 POSIX 路径]`，相对路径在这里算一次并用于排序。
 *
 * 调用方原先各自再算一次 `path.relative_to(root)`——在上千文档的规模上是可观的固定开销。
 *
 * 已知差异：递归只按 `Dirent` 判断目录（不跟随符号链接的目录），与 Python 3.13 的
 * `pathlib` 一致；`*.md` 匹配大小写敏感，而 Python 在 Windows 上因 `fnmatch` 归一化
 * 而大小写不敏感（项目文件一律小写 `.md`）。
 *
 * @param {string} root - story-bible 根目录（已解析）。
 * @returns {Array<[string, string]>} 按 `(相对路径小写, 相对路径)` 排序的列表。
 */
export function detailFiles(root) {
  const excluded = new Set(['_sources', '_meta', ...DERIVED_ROOT_PARTS])
  const entries = []
  /**
   * 递归收集。
   * @param {string} directory - 当前目录。
   * @returns {void}
   */
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.name.endsWith('.md')) continue
      const relative = relativePosix(full, root)
      if (excluded.has(relative.split('/', 1)[0])) continue
      if (entry.name === '索引.md' || entry.name === 'INDEX.md') continue
      entries.push([relative.toLowerCase(), relative, full])
    }
  }
  walk(root)
  entries.sort((left, right) => {
    if (left[0] !== right[0]) return left[0] < right[0] ? -1 : 1
    if (left[1] !== right[1]) return left[1] < right[1] ? -1 : 1
    return 0
  })
  return entries.map(([, relative, full]) => [full, relative])
}

/**
 * 单元的"持久状态签名"：正文里所有状态变化类字段的规范化键值对。
 * @param {string} text - 文件全文。
 * @returns {Array<[string, string]>} 签名；没有任何状态字段时为 `[['__missing_state__', '']]`。
 */
export function episodeStateSignature(text) {
  const stateLabels = new Set([...STATE_FIELDS].map((item) => normaliseLabel(item)))
  const values = bodyFields(text)
    .map(([key, value]) => [normaliseLabel(key), pyStrip(value)])
    .filter(([label]) => stateLabels.has(label))
  return values.length > 0 ? values : [['__missing_state__', '']]
}

/**
 * 两个状态签名是否相等（复刻 Python 元组的逐元素比较）。
 * @param {Array<[string, string]>} left - 左签名。
 * @param {Array<[string, string]>} right - 右签名。
 * @returns {boolean} 是否相等。
 */
function sameSignature(left, right) {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index][0] !== right[index][0] || left[index][1] !== right[index][1]) return false
  }
  return true
}

/**
 * 同卷内连续三个单元没有任何持久状态变化时报 `ARC_PACING_STALL`。
 *
 * @param {string} root - story-bible 根目录（已解析）。
 * @param {Document[]} documents - 已解析文档。
 * @returns {Issue[]} 发现；诊断的 `path` 是三个单元的相对路径（顿号连接）。
 */
export function validateEpisodePacing(root, documents) {
  /** @type {Map<string, Array<[string, string]>>} 目录 → [绝对路径, 全文] */
  const byVolume = new Map()
  for (const document of documents) {
    if (document.requirementKey === 'episode-ledger' && pyStr(getOr(document.metadata, 'type', '')) === 'episode-ledger') {
      const directory = dirname(document.path)
      const bucket = byVolume.get(directory)
      if (bucket === undefined) byVolume.set(directory, [[document.path, document.text]])
      else bucket.push([document.path, document.text])
    }
  }

  const issues = []
  for (const episodes of byVolume.values()) {
    episodes.sort((left, right) => {
      const leftName = basename(left[0])
      const rightName = basename(right[0])
      const leftFolded = leftName.toLowerCase()
      const rightFolded = rightName.toLowerCase()
      if (leftFolded !== rightFolded) return leftFolded < rightFolded ? -1 : 1
      if (leftName !== rightName) return leftName < rightName ? -1 : 1
      return 0
    })
    let runLength = 1
    for (let index = 1; index < episodes.length; index += 1) {
      if (sameSignature(episodeStateSignature(episodes[index][1]), episodeStateSignature(episodes[index - 1][1]))) {
        runLength += 1
      } else {
        runLength = 1
      }
      if (runLength === 3) {
        const window = episodes.slice(index - 2, index + 1)
        const paths = window.map(([path]) => relativePosix(path, root)).join('、')
        issues.push(issue('ARC_PACING_STALL', paths, `连续三个单元未检测到资源、关系、信息、阵营、风险或责任变化：${paths}；仅供人工复核`, 'warning'))
      }
    }
  }
  return issues
}

/**
 * 按显式 mechanism_profile 启用机制审计，并保持旧项目零新增告警。
 *
 * @param {Document[]} documents - 已解析文档。
 * @returns {Issue[]} 发现；未声明任何已登记剖面时**必然为空**。
 */
export function validateMechanismProfiles(documents) {
  const issues = []
  const activeProfiles = new Set()
  for (const document of documents) {
    const raw = getOr(document.metadata, 'mechanism_profile', [])
    const values = Array.isArray(raw) ? raw : [raw]
    const seen = new Set()
    for (const value of values) {
      const token = pyStrip(pyStr(value)).toLowerCase()
      if (!token || seen.has(token)) continue
      seen.add(token)
      const canonical = dictGet(MECHANISM_PROFILE_ALIASES, token) ?? token
      if (!MECHANISM_PROFILES.has(canonical)) {
        issues.push(issue('MECHANISM_PROFILE_INVALID', document.relative, `未登记的机制剖面：${token}；仅供人工复核`, 'warning'))
      } else {
        activeProfiles.add(canonical)
      }
    }
  }
  if (activeProfiles.size === 0) return issues

  for (const document of documents) {
    const { relative, text } = document
    const itemType = pyStr(getOr(document.metadata, 'type', ''))
    const missingByProfile = []
    for (const profile of [...activeProfiles].sort()) {
      const profileRequirements = dictGet(MECHANISM_REQUIREMENTS, profile)
      const requirements = profileRequirements === undefined ? undefined : dictGet(profileRequirements, itemType)
      if (!requirements || requirements.length === 0) continue
      const missing = requirements
        .filter((options) => !hasField(text, options))
        .map((options) => fieldLabel(options))
      // 日常单元是关系连载剖面的条件分支：只有显式标注日常才要求功能和行动钩子。
      if (profile === 'relationship-serial' && itemType === 'episode-ledger') {
        const daily = bodyFields(text).some(([key, value]) =>
          (key === '日常单元' || key === 'daily')
          && ['是', 'yes', 'true', '1'].includes(pyStrip(value).toLowerCase()))
        if (daily) {
          for (const options of [['日常功能'], ['行动钩子']]) {
            if (!hasField(text, options)) missing.push(fieldLabel(options))
          }
        }
      }
      if (missing.length > 0) {
        missingByProfile.push(`${profile}：${missing.join('、')}`)
      }
    }
    if (missingByProfile.length > 0) {
      issues.push(issue(
        'MECHANISM_FIELD_GAP',
        relative,
        `已启用机制剖面缺少可验证字段：${missingByProfile.join('；')}；仅供人工复核`,
        'warning',
      ))
    }
    // 机制成立不仅是字段齐全，还要满足最小因果不变量。
    if (activeProfiles.has('contingency-strategy') && (itemType === 'conflict-ledger' || itemType === 'multi-party-conflict')) {
      if (hasField(text, ['对手主动计划', '对手主动性']) && !hasField(text, ['备选方案', '退路'])) {
        issues.push(issue('MECHANISM_PLAN_SINGLE_LAYER', relative, '对手已有先手计划，但未记录备用方案或退出层；仅供人工复核', 'warning'))
      }
    }
    if (activeProfiles.has('epistemic-mystery') && (itemType === 'mystery' || itemType === 'mystery-ledger')) {
      if (hasField(text, ['揭示影响']) && !hasField(text, ['新义务'])) {
        issues.push(issue('MECHANISM_REVEAL_NO_DEBT', relative, '谜团揭示写了影响，却没有新增义务、风险或行动压力；仅供人工复核', 'warning'))
      }
    }
    if (activeProfiles.has('public-milestone') && (itemType === 'episode-ledger' || itemType === 'volume-beats')) {
      if (hasField(text, ['公开里程碑', '阶段性公开目标']) && !hasField(text, ['社会证明', '见证场景', 'social_proof'])) {
        issues.push(issue('MECHANISM_PUBLIC_PROOF_GAP', relative, '公开里程碑缺少见证者或可观察的社会证明；仅供人工复核', 'warning'))
      }
    }
    if (itemType === 'relationship-ledger' && (activeProfiles.has('relationship-serial') || activeProfiles.has('romance-network'))) {
      const contractFields = [
        ['双方行动', '互惠行动'],
        ['边界与同意', '边界'],
        ['未结债务', '新债务'],
      ]
      if (contractFields.some((options) => !hasField(text, options))) {
        issues.push(issue(
          'MECHANISM_RELATIONSHIP_CONTRACT_GAP',
          relative,
          '关系变化缺少互惠行动、边界/同意或未结债务中的可验证合同字段；仅供人工复核',
          'warning',
        ))
      }
    }
    if (activeProfiles.has('romance-network')) {
      const lowered = text.toLowerCase()
      if (itemType === 'relationship-ledger') {
        if (fieldValueContains(text, ['言情状态', 'romance_status'], ['暧昧', 'ambiguous'])) {
          const hasAmbiguityEvidence = hasField(
            text,
            ['暧昧信息差', '可观察暧昧证据', '暧昧证据', 'ambiguity_information_gap', 'ambiguity_evidence'],
          )
          const hasRedefinitionWindow = hasField(
            text,
            ['暧昧期限', '下一次重定义窗口', '重定义窗口', 'ambiguity_expiry', 'redefinition_window'],
          )
          if (!(hasAmbiguityEvidence && hasRedefinitionWindow)) {
            issues.push(issue(
              'ROMANCE_AMBIGUITY_EVIDENCE_GAP',
              relative,
              '暧昧关系缺少信息差/可观察行为证据或下一次重定义窗口；仅供人工复核',
              'warning',
            ))
          }
        }
        if (
          fieldValueContains(text, ['关系场域', '场域分布', 'relationship_fields'], ['→', '->', '迁移'])
          && !hasField(text, ['场域迁移触发', '场域桥接', '关系桥接', 'field_shift_bridge'])
        ) {
          issues.push(issue(
            'ROMANCE_GENRE_SHIFT_BRIDGE_GAP',
            relative,
            '关系线发生场域迁移，却没有记录迁移触发、局部规则变化或关系桥接；仅供人工复核',
            'warning',
          ))
        }
      }
      if (itemType === 'episode-ledger') {
        const daily = bodyFields(text).some(([key, value]) =>
          (key === '日常单元' || key === 'daily')
          && ['是', 'yes', 'true', '1'].includes(pyStrip(value).toLowerCase()))
        if (daily && (
          !hasField(text, ['日常功能', 'daily_function', '关系桥', '资源桥', '信息桥', '压力桥', '后果桥'])
          || !hasField(text, ['主线接口与下一钩子', '主线接口', 'mainline_interface'])
        )) {
          issues.push(issue(
            'ROMANCE_DAILY_BRIDGE_GAP',
            relative,
            '日常言情单元缺少关系/资源/信息/压力/后果桥，或没有接回主线接口；仅供人工复核',
            'warning',
          ))
        }
      }
      const intimacyReward = (
        hasField(text, ['亲密回报', 'intimacy_reward'])
        || fieldValueContains(text, ['事件回报', 'event_reward'], ['亲密', 'intimacy'])
        || ['事件回报：亲密', '事件回报: 亲密', 'event_reward: intimacy', 'event reward: intimacy']
          .some((token) => lowered.includes(token))
      )
      if (itemType === 'episode-ledger' && intimacyReward) {
        if (!hasField(text, ['同意检查', '明确同意', '边界与同意', '拒绝权', '退出路径', 'consent_checkpoint'])) {
          issues.push(issue(
            'ROMANCE_INTIMACY_CONSENT_GAP',
            relative,
            '亲密回报没有记录清醒、具体且可撤回的同意检查、拒绝权或退出路径；仅供人工复核',
            'warning',
          ))
        }
        if (!hasField(text, ['关系回报层级', 'payoff_tier'])) {
          issues.push(issue(
            'ROMANCE_PAYOFF_TIER_GAP',
            relative,
            '亲密回报没有标明微回报、阶段回报或终局回报层级；仅供人工复核',
            'warning',
          ))
        }
        const stateDeltaTerms = [
          '信任', '可靠', '亲密度', '边界', '互惠', '关系升温', '关系变化', '公开状态',
          '私密状态', '资源', '风险', '身份', '选择空间', '责任', '债务', '声誉', '阵营',
        ]
        if (!fieldValueContains(
          text,
          ['关系回报后的持久变化', '亲密回报后的状态变化', '持久状态变化', '关系变化', 'payoff_state_delta'],
          stateDeltaTerms,
        )) {
          issues.push(issue(
            'ROMANCE_PAYOFF_STATE_GAP',
            relative,
            '亲密回报没有记录关系向量、公开状态、资源、风险、身份、责任或选择空间的持久变化；仅供人工复核',
            'warning',
          ))
        }
        if (!hasField(text, ['双方选择', '参与者选择', '互惠选择', 'participant_choices'])) {
          issues.push(issue(
            'ROMANCE_ONE_SIDED_AGENCY',
            relative,
            '亲密回报没有记录双方各自的主动选择；救援、沉默或资源给予不能单独证明爱情；仅供人工复核',
            'warning',
          ))
        }
        if (
          ['救援', '保护', '救命', '资源交换', '金钱'].some((token) => lowered.includes(token))
          && !hasField(text, ['亲密回报代价', '亲密代价', '回报支付的代价', 'payoff_cost', 'intimacy_reward_cost'])
        ) {
          issues.push(issue(
            'ROMANCE_DEBT_TO_LOVE',
            relative,
            '救援、保护或资源交换与亲密回报混在一起，却没有分别记录亲密代价和未结债务；不得把人情直接兑换成爱情；仅供人工复核',
            'warning',
          ))
        }
      }
      if (itemType === 'relationship-ledger' && hasField(text, ['关系状态', '当前状态'])) {
        if (!hasField(text, ['触发事件', '关系证据', 'relationship_evidence_scene'])) {
          issues.push(issue(
            'ROMANCE_RELATIONSHIP_WITHOUT_TRIGGER',
            relative,
            '言情关系状态没有绑定可观察的触发事件或关系证据场景；仅供人工复核',
            'warning',
          ))
        }
      }
    }
    if (activeProfiles.size > 0 && itemType === 'episode-ledger') {
      if (!hasField(text, ['持久状态变化', '关系变化', '资源变化', '信息变化', '阵营变化', '风险变化', '责任变化'])) {
        issues.push(issue('MECHANISM_STATE_DELTA_MISSING', relative, '启用机制剖面的单元没有可追踪的持久状态变化；仅供人工复核', 'warning'))
      }
    }
  }
  return issues
}

/**
 * 判定一个文档用哪一组字段要求来审。
 *
 * @param {string} path - 文件绝对路径。
 * @param {Record<string, any>} metadata - frontmatter。
 * @returns {string|null} {@link REQUIREMENTS} 的键，或 `null`（表示不审字段）。
 */
export function requirementKey(path, metadata) {
  const itemType = pyStr(getOr(metadata, 'type', ''))
  if (VALID_TYPES.has(itemType) && Object.hasOwn(REQUIREMENTS, itemType)) return itemType
  if (basename(dirname(path)) === 'characters') return 'character'
  if (basename(path) === '总纲.md') return 'master-outline'
  if (basename(path) === '卷纲.md') return 'volume-outline'
  return null
}

/**
 * 判断读取失败是否属于源实现捕获的 `(OSError, UnicodeError)`。
 *
 * Node 侧：解码失败是 `TypeError`（`TextDecoder(fatal)`），IO 失败是带 `code` 的
 * `Error`（`ENOENT` / `EISDIR` / `EPERM` …）。
 * @param {unknown} error - 抛出的值。
 * @returns {boolean} 是否按"文件不可读"上报。
 */
function isReadFailure(error) {
  if (error instanceof TypeError) return true
  return error instanceof Error && typeof error.code === 'string'
}

/**
 * 副卡专项审计：隔离、兼容调整是否做过、以及是否存在"凭空新增的世界规则"信号。
 *
 * 只在项目确实存在副卡时才产出，纯主卡项目零影响。
 *
 * @param {string} root - story-bible 根目录（已解析）。
 * @returns {Issue[]} 发现。
 */
export function auditSecondaryCards(root) {
  const cards = listCards(root)
  const secondary = cards.filter((card) => card.tier === SECONDARY)
  if (secondary.length === 0) return []

  const issues = []
  const primaryTitles = new Set(
    cards
      .filter((card) => card.tier !== SECONDARY && pyStr(card.title).length >= 2)
      .map((card) => pyStr(card.title)),
  )
  for (const card of secondary) {
    if (card.compat_status !== COMPAT_ADJUSTED) {
      issues.push(issue(
        'SECONDARY_COMPAT_PENDING',
        card.path,
        `副卡 ${card.id} 尚未完成兼容调整（secondary_compat.status=`
        + `${card.compat_status}）；主卡齐备后必须跑 scripts/sync_secondary_cards.py`,
        'warning',
      ))
    }
    const overlaps = [...primaryTitles]
      .filter((title) => title && pyStr(card.text).includes(title))
      .sort()
    if (overlaps.length > 0) {
      issues.push(issue(
        'SECONDARY_OVERLAPS_PRIMARY',
        card.path,
        `副卡 ${card.id} 正文提及主卡对象标题「${overlaps.slice(0, 5).join('、')}」；`
        + '请确认口径与主卡一致，冲突时改副卡',
        'warning',
      ))
    }
  }
  for (const violation of isolationViolationsOf(cards)) {
    issues.push(issue(
      'SECONDARY_ISOLATION_BREACH',
      violation.path,
      violation.message,
      'warning',
    ))
  }
  return issues
}

/**
 * 审计入口（整次调用包在一个 `textcache` 读取作用域里，对应 Python 的 `@scoped`）。
 *
 * 只读，不写盘。目录级重解析点检查在一次审计里只做一遍（目录共享，文件数远多于目录数）。
 *
 * @param {string} root - story-bible 目录（或其上级项目根由调用方解析好）。
 * @returns {Issue[]} 全部发现；只有 `ROOT_REPARSE` / `ROOT_MISSING` 会在根不可用时返回。
 *   除 `NARRATIVE_DRAFT_EMPTY` 是 `advisory` 外，其余全部是 `warning`（不阻断）。
 */
export const audit = scoped(function audit(root) {
  const rawRoot = String(root)
  if (isReparsePoint(rawRoot) || hasReparseComponent(rawRoot, dirname(rawRoot))) {
    return [issue('ROOT_REPARSE', rawRoot, 'story-bible 路径不能包含符号链接或 Junction')]
  }
  const resolvedRoot = resolve(rawRoot)
  // Python `not root.exists() or not root.is_dir()`：`OSError` 一律算"不存在"。
  let rootStat
  try {
    rootStat = statSync(resolvedRoot)
  } catch {
    rootStat = undefined
  }
  if (rootStat === undefined || !rootStat.isDirectory()) {
    return [issue('ROOT_MISSING', resolvedRoot, 'story-bible 目录不存在')]
  }
  const issues = []
  /** @type {Document[]} */
  const documents = []
  /** @type {Map<string, boolean>} 目录级重解析点记忆表 */
  const reparseMemo = new Map()
  // 已知 ID 集合必须在读文件之前就存在：frontmatter 解析失败的卡片也要把能取到的 ID
  // 登记进来（见下），否则别的卡片引用它时会产出"引用未登记对象"的**假**诊断。
  const knownIds = new Set()
  /** @type {Map<string, string[]>} */
  const idLocations = new Map()
  for (const [path, relative] of detailFiles(resolvedRoot)) {
    if (hasReparseComponent(path, resolvedRoot, { memo: reparseMemo })) {
      issues.push(issue('NARRATIVE_PATH_UNSAFE', relative, '叙事对象包含符号链接或 Junction', 'warning'))
      continue
    }
    let text
    try {
      text = readSourceText(path)
    } catch (error) {
      if (!isReadFailure(error)) throw error
      issues.push(issue('NARRATIVE_FILE_UNREADABLE', relative, `无法读取叙事对象：${errorMessage(error)}`, 'warning'))
      continue
    }
    const [metadata, parseIssues] = parseFrontmatter(text)
    if (parseIssues.length > 0) {
      // 解析失败**不能**静默丢弃。静默丢弃有两重后果：这张卡自己一条诊断都没有
      // （"审计跑过了、没问题"是假的），而且它的 ID 不进已知集合，于是**别的卡引用它**
      // 会被报成「引用未登记对象」——对象明明就在库里，只是它自己解析不了。
      // 所以这里把失败明确报出来，并把能取到的 ID 照样登记。
      issues.push(issue(
        'NARRATIVE_FRONTMATTER_INVALID', relative,
        `叙事对象 frontmatter 无法解析，本次不对它做字段审计：${parseIssues[0].message}`
        + (parseIssues.length > 1 ? `（另有 ${parseIssues.length - 1} 条解析问题）` : ''),
        'warning',
      ))
      const rawId = getOr(metadata, 'id', undefined)
      if (typeof rawId === 'string' && isValidId(rawId)) knownIds.add(rawId)
      const identityField = dictGet(LEDGER_ID_FIELDS, pyStr(getOr(metadata, 'type', '')))
      const identityId = identityField ? getOr(metadata, identityField, undefined) : undefined
      if (typeof identityId === 'string' && isValidId(identityId)) knownIds.add(identityId)
      continue
    }
    documents.push({ path, relative, metadata, text, requirementKey: requirementKey(path, metadata) })
  }

  for (const document of documents) {
    const itemId = getOr(document.metadata, 'id', undefined)
    if (typeof itemId === 'string' && isValidId(itemId)) {
      knownIds.add(itemId)
      const bucket = idLocations.get(itemId)
      if (bucket === undefined) idLocations.set(itemId, [document.relative])
      else bucket.push(document.relative)
    }
    const identityField = dictGet(LEDGER_ID_FIELDS, document.requirementKey ?? '')
    const identityId = identityField ? getOr(document.metadata, identityField, undefined) : undefined
    if (typeof identityId === 'string' && isValidId(identityId)) knownIds.add(identityId)
  }

  for (const document of documents) {
    const { relative, metadata, text, requirementKey: key } = document
    if (!key) continue
    const bodyFieldLabels = new Set(bodyFields(text).map(([fieldKey]) => fieldKey))
    const itemType = pyStr(getOr(metadata, 'type', ''))
    issues.push(...validateMetadata(relative, metadata, bodyFieldLabels))
    issues.push(...validateBodyEnums(relative, text, itemType))
    issues.push(...validateReferences(relative, metadata, knownIds))
    issues.push(...validateBodyLedgerIdentifiers(relative, text, itemType, knownIds))
    issues.push(...validateBodyReferences(relative, text, knownIds))
    const itemId = getOr(metadata, 'id', undefined)
    if (typeof itemId === 'string' && isValidId(itemId) && (idLocations.get(itemId)?.length ?? 0) > 1) {
      issues.push(issue(
        'NARRATIVE_ID_DUPLICATE',
        relative,
        `对象 ID 重复：${itemId}；冲突文件：${idLocations.get(itemId).join('、')}；仅供人工复核`,
        'warning',
      ))
    }
    if (isEmptyDraftEntrypoint(relative, metadata, text)) {
      issues.push(issue(
        'NARRATIVE_DRAFT_EMPTY',
        relative,
        `${pyStr(getOr(metadata, 'type', key))} 规划入口当前明确为空，等待补写；不表示结构完整或内容已确认`,
        'advisory',
      ))
      continue
    }
    const missing = REQUIREMENTS[key]
      .filter((options) => !hasField(text, options))
      .map((options) => fieldLabel(options))
    if (missing.length > 0) {
      issues.push(issue(
        'NARRATIVE_FIELD_GAP',
        relative,
        `${pyStr(getOr(metadata, 'type', key))} 缺少计划字段/章节：${missing.join('、')}；仅供人工复核`,
        'warning',
      ))
    }
  }
  issues.push(...validateEpisodePacing(resolvedRoot, documents))
  issues.push(...validateMechanismProfiles(documents))
  issues.push(...auditSecondaryCards(resolvedRoot))
  return issues
})
