/**
 * 两技能**联合端到端自检**：用一个中性项目把设定侧与创作侧的真实入口串起来。
 *
 * 源实现：`novel-setting-skill/scripts/joint_selfcheck.py`。
 *
 * ```bash
 * python scripts/joint_selfcheck.py --json          # 全程离线：没有模型、没有 GPU
 * ```
 *
 * 串起来的链路（方案第 13.1 节）：
 *
 *     bootstrap → P0 作者配置 → P2 第一卷角色对象 → 酒馆多对象拆分 → 本卷采用 →
 *     P6a 草案 → 假立绘后端 + 核验记录 → 交接签发与时效 → maker 编译（含配置区块与作用域过滤）→
 *     卷末状态包 → 第二卷角色准备
 *
 * 为什么值得单独有一个入口：两个技能各自的单测全绿，只能说明"每一边自洽"。
 * **契约是在缝上失效的**——设定侧写了字段、创作侧不认；或者交接签了、maker 读的是别卷。
 * 这条链路每一步都用真实的 CLI / 库入口，且**不写任何真实项目**（全程在临时目录里）。
 *
 * 关于"计划里的粗粒度 upsert"：P0–P6 的草案计划里，产物正文是模型/作者产出的。
 * 执行器（正确地）拒绝没有渲染内容的 upsert，所以本脚本按文档规定的流程，
 * 先把确认过的答案渲染成实际 Markdown，再替换成 `write-file` 变更项——
 * 这一步就是把"作者确认的字段"变成"作者确认的字节"，也是真实使用时该做的事。
 *
 * 移植说明（**与源实现的唯一结构性差异**）：
 *
 * - 源实现用 `subprocess.run([sys.executable, script, ...])` 把每个步骤交给**子进程**；
 *   JS 侧改为**进程内调用**已移植的命令入口（`runBootstrapStoryBible` /
 *   `runTavernExtractionPlan` / `runExportVolumeEndState`）。语义等价（同样的 argv、
 *   同样的退出码与 stdout），但不再需要 `child_process`——那在受限沙箱里会被拒绝
 *   （`PORTING.md` §8 第 2 条）。
 * - 创作侧（`novel-maker` 包）的模块按**候选路径**解析：源码树布局与安装后的平铺
 *   `node_modules/` 布局各一条（见 {@link MAKER_BASES}）。两条都不可用时抛出
 *   `SelfCheckFailed`，由调用方如实报告——而不是把"没跑过那条缝"伪装成通过。
 * - `--keep` 的目录由调用方负责清理；不给 `--keep` 时用 `mkdtempSync` 建临时目录并在
 *   结束时删除（等价于 `tempfile.TemporaryDirectory()`）。
 *
 * @module commands/joint-selfcheck
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { jsonDumps, readJsonFile } from '../lib/json.js'
import { atomicWriteText } from '../lib/fsx.js'
import { sha256Text } from '../lib/hashing.js'
import { AUTHORING_POLICY_PATH, policyStatus, resolvedRuntimePolicy } from '../story-bible/authoring-policy.js'
import { approvePlan, buildPreconditions, planDigest, validatePlan } from '../story-bible/change-plans.js'
import { normalizeCard } from '../story-bible/character-cards-decode.js'
import {
  RECORD_RELATIVE, auditIllustrations, executeIllustrationPlan, planIllustrations,
} from '../story-bible/comfyui.js'
import { buildDraft } from '../story-bible/draft-parts/index.js'
import { signHandoff, verifyHandoff } from '../story-bible/handoff.js'
import { checkVolumeRoster } from '../story-bible/identity.js'
import { applyPlan } from '../story-bible/plan-execution.js'
import { adoptionEligible, resolveUsageRefs } from '../story-bible/secondary-cards.js'
import { buildMaterialPackage, materialPointers } from '../story-bible/tavern-extraction.js'
import { runTavernExtractionPlan, sourceIdFor } from '../story-bible/tavern-extraction-plan.js'
import { resolveStateBasis } from '../story-bible/volume-state.js'
import { runBootstrapStoryBible } from './bootstrap-story-bible.js'
import { commandResult, flag, option, parseArgvOrError } from './cli-run.js'
import { planVolumeCharacters } from './prepare-volume-characters.js'

/** 自检未通过。 */
export class SelfCheckFailed extends Error {
  /**
   * @param {string} message - 中文原因。
   */
  constructor(message) {
    super(message)
    this.name = 'SelfCheckFailed'
  }
}

/**
 * 创作侧模块的候选基址（相对本模块）。
 *
 * 1. **合并包**：`novel-workshop` 自带创作侧内核，那些模块就在同一个 `src/` 下，
 *    因此基址是 `../`。注意 `new URL(relative, import.meta.url)` 会**先剥掉文件名**，
 *    所以从 `src/commands/joint-selfcheck.js` 出发，`../` 已经落在 `src/`，
 *    写成 `../../` 会多上一层。
 * 2. 源码树（分两个包的旧布局）：`<SKILL>/novel-maker-skill/packages/novel-maker/src/`。
 * 3. 安装后（分两个包的旧布局）：两个包在同一个 `node_modules/` 里互为兄弟，
 *    因此是 `node_modules/dsh-novel-maker/src/`。
 *
 * 顺序是「先本包、后旧布局」：合并包里第一个候选必然命中，不必再去数目录层数。
 * 保留后两个候选是为了让这个模块在旧的双包布局下仍然可用。
 *
 * @type {string[]}
 */
export const MAKER_BASES = Object.freeze([
  '../',
  '../../../../../novel-maker-skill/packages/novel-maker/src/',
  '../../../dsh-novel-maker/src/',
])

/**
 * 惰性加载一个创作侧模块。
 *
 * @param {string} relative - 相对创作侧 `src/` 的路径，例如 `runtime/compiler.js`。
 * @returns {Promise<object>} 模块命名空间。
 * @throws {SelfCheckFailed} 所有候选路径都不可用时。
 */
async function loadMakerModule(relative) {
  const failures = []
  for (const base of MAKER_BASES) {
    const url = new URL(`${base}${relative}`, import.meta.url)
    try {
      return await import(url.href)
    } catch (error) {
      failures.push(`${url.href}：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new SelfCheckFailed(`创作侧模块不可用：${relative}（${failures.join('；')}）`)
}

/** 角色卡模板（与源实现逐字一致）。 */
export const CARD_TEMPLATE = `---
id: {object_id}
entity_id: {entity_id}
type: character
status: {status}
scope: volume
volume: {volume}
state_basis: volume-start
source: {source}
last_reviewed: {date}
version: 0.1.0
changelog: [{{date: {date}, note: {note}}}]
depends_on: []
{extra}---

# {name}

## 角色状态卡

- 角色当前目标：{goal}

## 外貌

- 面容：清瘦，眉眼偏冷
- 记忆点：左眉一道浅疤

## 穿衣

- 日常着装：深灰立领衬衫与旧呢外套
`

/**
 * 渲染一张本卷角色卡正文。
 *
 * @param {object} params - 字段。
 * @param {string} params.objectId - 对象 ID。
 * @param {string} params.entityId - 实体 ID。
 * @param {string} params.volume - 卷号。
 * @param {string} params.name - 角色名。
 * @param {string} params.goal - 当前目标。
 * @param {string} params.date - `last_reviewed` 日期。
 * @param {string} [params.source] - 来源。
 * @param {string} [params.status] - 状态。
 * @param {string} [params.extra] - 追加在 `depends_on` 之后的 frontmatter 行。
 * @returns {string} 卡正文。
 */
export function cardText({
  objectId, entityId, volume, name, goal, date,
  source = 'https://example.invalid/selfcheck', status = 'confirmed', extra = '',
}) {
  return CARD_TEMPLATE
    .replaceAll('{object_id}', objectId)
    .replaceAll('{entity_id}', entityId)
    .replaceAll('{status}', status)
    .replaceAll('{volume}', volume)
    .replaceAll('{source}', source)
    .replaceAll('{date}', date)
    .replaceAll('{note}', '自检：建立本卷角色对象')
    .replaceAll('{extra}', extra)
    .replaceAll('{name}', name)
    .replaceAll('{goal}', goal)
}

/** P0 作者配置（明确"关闭"这一中性档）。 */
export const POLICY_DISABLED = {
  schema_version: 1,
  policy_id: 'POLICY-MAIN',
  revision: 1,
  status: 'confirmed',
  enabled: false,
  level: null,
  cadence: null,
  catalog: null,
  confirmation_ref: 'story-bible/_meta/阶段生成记录/P0.json',
  overrides: [],
}

/** 自检用的 ComfyUI 配置（离线，不会真的连网）。 */
export const CONFIG_TEXT = `# ComfyUI 立绘配置

\`\`\`yaml
comfyui:
  base_url: http://127.0.0.1:8188
  timeout_seconds: 30
model:
  diffusion: anima.safetensors
  clip: qwen.safetensors
  clip_type: qwen
  vae: vae.safetensors
  lora:
  lora_strength: 1.0
sampling:
  sampler: euler
  scheduler: simple
  steps: 20
  cfg: 5.0
  denoise: 1.0
prompt:
  positive_prefix: masterpiece, best quality,
  negative: lowres, bad hands
size:
  width: 832
  height: 1216
seed:
  value: 12345
\`\`\`
`

/** 假立绘后端：返回固定的 PNG 头 + 自检标记，全程不连网。 */
export class FakeBackend {
  /**
   * @param {Record<string, unknown>} workflow - 工作流（本实现不读它）。
   * @param {{deadlineSeconds?: number}} [options] - 超时（忽略）。
   * @returns {Buffer} PNG 字节。
   */
  render(workflow, options = {}) {
    void workflow
    void options
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('selfcheck', 'utf8'),
    ])
  }
}

/**
 * 渲染 upsert → 批准 → 执行器写入。
 *
 * 返回执行结果；计划无效或写入未完成时抛 {@link SelfCheckFailed}。
 *
 * @param {string} projectRoot - 项目根目录。
 * @param {Record<string, any>} plan - 草案计划。
 * @param {Record<string, string>} rendered - 路径 → 已渲染正文。
 * @returns {Record<string, any>} 执行结果。
 * @throws {SelfCheckFailed} 计划无效或写入未完成时。
 */
export function renderAndApply(projectRoot, plan, rendered) {
  /** @type {Array<Record<string, any>>} */
  const changeSet = []
  for (const item of plan.change_set) {
    const path = item.path
    if (item.operation === 'upsert' && Object.hasOwn(rendered, path)) {
      const content = rendered[path]
      changeSet.push({
        operation: 'write-file',
        path,
        content,
        content_digest: sha256Text(content),
      })
    } else {
      changeSet.push(item)
    }
  }
  const updated = { ...plan }
  updated.change_set = changeSet
  updated.preconditions = buildPreconditions(projectRoot, plan.write_set)
  updated.approval = { status: 'pending' }
  updated.plan_digest = planDigest(updated)
  const issues = validatePlan(updated, { project_root: projectRoot })
  if (issues.length > 0) {
    throw new SelfCheckFailed(
      '计划无效：' + issues.map((item) => `${item.code}: ${item.message}`).join('；'),
    )
  }
  const approved = approvePlan(updated, updated.plan_digest, { project_root: projectRoot })
  const result = applyPlan(approved, projectRoot, { confirmation: approved.plan_digest })
  if (result.status !== 'complete') {
    throw new SelfCheckFailed(`写入未完成：${pyRepr(result)}`)
  }
  return result
}

/**
 * 把步骤清单渲染成两种输出形态。
 *
 * @param {Array<{step: string, ok: boolean, detail: string}>} steps - 步骤清单。
 * @param {{asJson?: boolean}} [options] - 输出模式。
 * @returns {{stdout: string, passed: boolean}} 文本与总体结论。
 */
export function report(steps, options = {}) {
  if (options.asJson === true) {
    const payload = { steps, passed: steps.every((item) => item.ok) }
    return { stdout: jsonDumps(payload, { indent: '  ', trailingNewline: true }), passed: payload.passed }
  }
  let out = ''
  for (const item of steps) {
    out += (item.ok ? '[OK] ' : '[!!] ') + item.step + '：' + item.detail + '\n'
  }
  const passed = steps.every((item) => item.ok)
  out += '联合自检：' + (passed ? '通过' : '未通过') + '\n'
  return { stdout: out, passed }
}

/**
 * 跑完整条链路，返回步骤清单。
 *
 * 每一步失败都会立刻抛 {@link SelfCheckFailed}（与源实现的 `record()` 一致），
 * 由调用方把它变成一条 `终止` 步骤。
 *
 * @param {string} root - 工作根目录（自检项目建在 `<root>/proj/`）。
 * @param {{date?: string}} [options] - 自检日期（ISO，保证可复现）。
 * @returns {Promise<Array<{step: string, ok: boolean, detail: string}>>} 步骤清单。
 * @throws {SelfCheckFailed} 任一步骤失败时。
 */
export async function run(root, options = {}) {
  const date = options.date ?? '2026-09-13'
  /** @type {Array<{step: string, ok: boolean, detail: string}>} */
  const steps = []
  /**
   * 记录一步；失败即终止。
   * @param {string} step - 步骤名。
   * @param {boolean} ok - 是否通过。
   * @param {string} detail - 细节。
   * @returns {void}
   */
  const record = (step, ok, detail) => {
    steps.push({ step, ok: Boolean(ok), detail })
    if (!ok) throw new SelfCheckFailed(`${step}：${detail}`)
  }

  const project = join(root, 'proj')
  mkdirSync(project, { recursive: true })
  const storyBible = join(project, 'story-bible')
  const config = join(project, 'comfy.md')
  writeFileSync(config, CONFIG_TEXT, 'utf8')

  // 1 · 建库
  const bootstrap = await runBootstrapStoryBible([project, '--execute'], {})
  writeFileSync(join(storyBible, '_meta', 'ComfyUI.md'), CONFIG_TEXT, 'utf8')
  const indexFile = join(storyBible, '索引.md')
  record('bootstrap 建库', bootstrap.exitCode === 0 && isFile(indexFile), toPosix(indexFile))

  // 2 · P0：作者配置（明确"关闭"这一中性档）
  const policyPath = join(storyBible, ...AUTHORING_POLICY_PATH.split('/'))
  mkdirSync(dirname(policyPath), { recursive: true })
  writeFileSync(policyPath, jsonDumps(POLICY_DISABLED, { indent: '  ' }), 'utf8')
  const status = policyStatus(storyBible)
  record(
    'P0 作者配置（confirmed / enabled=false）',
    status.status === 'confirmed' && status.enabled === false,
    `revision ${status.revision}｜digest ${String(status.digest).slice(0, 12)}…`,
  )

  const resolved = resolvedRuntimePolicy(storyBible, { volume: 'volume-01' })
  record(
    '运行时配置对象（严格形状）',
    resolved.ok && resolved.policy.level === null && resolved.policy.cadence === null,
    'enabled=false → level/cadence/catalog 全为 null，不继承历史启用值',
  )

  // 3 · P2：第一卷角色对象 + 登记表 + 分卷清单
  const volume = 'volume-01'
  const cards = { 'CHAR-A': 'CHAR-A-V01', 'CHAR-B': 'CHAR-B-V01' }
  for (const [entityId, objectId] of Object.entries(cards)) {
    const path = join(storyBible, 'characters', volume, `${objectId}.md`)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, cardText({
      objectId,
      entityId,
      volume,
      name: entityId.replace('CHAR-', ''),
      date,
      goal: '先在当铺站住脚',
    }), 'utf8')
  }
  const registry = {
    schema_version: 1,
    contract_version: 2,
    entities: Object.entries(cards).map(([entityId, objectId]) => ({
      entity_id: entityId,
      type: 'character',
      name: entityId.replace('CHAR-', ''),
      legacy_ids: [entityId],
      instances: [{ volume, object_id: objectId }],
    })),
  }
  const metaDir = join(storyBible, '_meta')
  mkdirSync(metaDir, { recursive: true })
  writeFileSync(join(metaDir, '实体登记表.json'), jsonDumps(registry, { indent: '  ' }), 'utf8')
  const manifest = {
    schema_version: 1,
    contract_version: 2,
    volume,
    state_basis: 'initial',
    roles: Object.entries(cards).map(([entityId, objectId]) => ({
      entity_id: entityId,
      object_id: objectId,
      path: `characters/${volume}/${objectId}.md`,
      type: 'character',
      card_tier: 'primary',
      role_state: 'required',
      adoption: 'adopted',
      state_basis: 'initial',
      preparation: 'ready',
      illustration: objectId,
    })),
    unresolved: [],
  }
  const manifestPath = join(metaDir, '分卷清单', `${volume}.json`)
  mkdirSync(dirname(manifestPath), { recursive: true })
  writeFileSync(manifestPath, jsonDumps(manifest, { indent: '  ' }), 'utf8')
  const roster = checkVolumeRoster(storyBible, volume)
  record(
    'P2 第一卷角色对象',
    roster.ready,
    `required ${roster.required.length}｜有效对象 ${roster.roles.length}`,
  )

  // 4 · 酒馆多对象拆分（离线注入固定的拆分结果）
  //
  // 这张夹具卡必须是**酒馆自己也接受**的 V2 卡：`normalizeCard` 现在会在归一化之前
  // 跑 `validateCardSpec`（审计 B08），只按 `spec` 判定会让 `spec_version:"1.0"` 这类卡
  // "导入成功"却在酒馆里失败。缺的必需字段按空值补齐，这样它们会走材料包的
  // `empty_fields` 分支（处置为 ignored），不改变覆盖记录里已有条目的语义。
  const neutral = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: '中性卡',
      description: '丙：沉默的守门人。',
      personality: '寡言。',
      scenario: '雨夜抵达同一座桥。',
      first_mes: '「桥断了。」',
      mes_example: '<START>\n{{user}}：你是谁？\n{{char}}：过路的。',
      creator_notes: '',
      system_prompt: '你必须保持简短。',
      post_history_instructions: '',
      alternate_greetings: [],
      tags: ['中性'],
      creator: 'tester',
      character_version: '1.0',
      extensions: {},
      character_book: {
        name: '中性世界书',
        extensions: {},
        entries: [
          { name: '断桥规则', keys: ['桥'], content: '桥只有一次通过的机会。', constant: true },
        ],
      },
    },
  }
  // 来源身份必须和 CLI 的发现结果一致：它由**文件身份 + 内容版本**派生，不是固定字符串。
  // 自检在这里按同一规则重算，才能验证"来源覆盖"真的对得上，而不是自己造一个 ID 自证。
  const cardsDir = join(root, 'cards')
  mkdirSync(cardsDir, { recursive: true })
  const neutralPath = join(cardsDir, 'neutral.json')
  writeFileSync(neutralPath, jsonDumps(neutral), 'utf8')

  const loaded = normalizeCard(neutral, { source_file: 'neutral.json' })
  const materialPackage = buildMaterialPackage(loaded, { source_id: sourceIdFor(neutralPath, loaded.digest) })
  // 覆盖记录：每段材料都要有处置，且 extracted 必须回链到真实对象；空值／控制文本／示例
  // 表现如实写 ignored 或 evidence-only（方案 5.4）。字段级记录覆盖该字段名下的片段。
  const linked = {
    '/data/description': ['CHAR-C-V01'],
    '/data/character_book/entries/0': ['WB-BRIDGE-V01'],
  }
  const metadataPointers = new Set([
    '/data/name', '/data/creator', '/data/character_version', '/data/tags',
  ])
  const ignoredNotes = '空值、控制文本或载体元数据，无需成为对象'
  const emptyFields = new Set(materialPackage.empty_fields ?? [])
  /**
   * 单段材料的处置判定。
   * @param {string} pointer - 材料指针。
   * @returns {string} `extracted` / `ignored` / `evidence-only`。
   */
  const disposition = (pointer) => {
    if (Object.hasOwn(linked, pointer)) return 'extracted'
    if (metadataPointers.has(pointer) || emptyFields.has(pointer)) return 'ignored'
    return 'evidence-only'
  }

  const extraction = {
    schema_version: 1,
    batch_id: `${volume}-selfcheck`,
    source: {
      source_id: materialPackage.source_id,
      source_digest: materialPackage.source_digest,
    },
    candidates: [
      {
        candidate_id: 'C-1',
        object_id: 'CHAR-C-V01',
        entity_id: 'CHAR-C',
        type: 'character',
        name: '丙',
        scope: 'volume',
        coverage: 'extracted',
        source_refs: [{ source_id: materialPackage.source_id, pointer: '/data/description' }],
        fields: { 身份与定位: '沉默的守门人' },
      },
      {
        candidate_id: 'C-2',
        object_id: 'WB-BRIDGE-V01',
        entity_id: 'WB-BRIDGE',
        type: 'world-domain',
        name: '断桥规则',
        scope: 'volume',
        coverage: 'extracted',
        source_refs: [{
          source_id: materialPackage.source_id,
          pointer: '/data/character_book/entries/0',
        }],
      },
    ],
    coverage: materialPointers(materialPackage).map((pointer) => ({
      source_id: materialPackage.source_id,
      pointer,
      state: disposition(pointer),
      objects: [...(linked[pointer] ?? [])],
      note: Object.hasOwn(linked, pointer) ? null : ignoredNotes,
    })),
    unresolved: [],
  }
  const extractionPath = join(root, 'extraction.json')
  writeFileSync(extractionPath, jsonDumps(extraction), 'utf8')
  const tavern = await runTavernExtractionPlan([
    storyBible, '--cards-dir', cardsDir, '--volume', volume,
    '--extraction', extractionPath, '--json',
  ], {})
  record('酒馆多对象拆分（材料包 → 校验 → 覆盖 → 路由）', tavern.exitCode === 0, `exit=${tavern.exitCode}`)
  const plan = JSON.parse(tavern.stdout)
  const written = applyPlan(
    approvePlan(
      { ...plan, approval: { status: 'approved', approved_digest: plan.plan_digest } },
      plan.plan_digest,
      { project_root: project },
    ),
    project,
    { confirmation: plan.plan_digest },
  )
  record('按类型与卷落盘', written.status === 'complete', written.written.join('、'))
  record(
    '候选默认未采用（不进入正式上下文）',
    adoptionEligible(storyBible, 'CHAR-C-V01', { volume }).code === 'SECONDARY_NOT_ADOPTED',
    'CHAR-C-V01 的 adoption 是 candidate',
  )

  // 5 · 本卷采用：作者明确采用之后才能用
  const candidatePath = join(storyBible, 'characters', volume, 'CHAR-C-V01.md')
  const candidateText = readFileSync(candidatePath, 'utf8').replace(
    'adoption: {status: candidate, volume: volume-01}',
    'adoption: {status: adopted, volume: volume-01, against: [CHAR-A-V01], '
    + 'evidence: 自检-作者确认}',
  )
  writeFileSync(candidatePath, candidateText, 'utf8')
  const usage = resolveUsageRefs(
    storyBible, ['CHAR-A-V01', 'CHAR-C-V01', 'WB-BRIDGE-V01'], { volume },
  )
  const resolvedIds = new Set(usage.resolved.map((item) => item.id))
  /** @type {Record<string, string>} */
  const rejected = {}
  for (const item of usage.rejected) rejected[item.id] = item.code
  record(
    '本卷采用资格与 usage_refs 解析',
    resolvedIds.size === 2 && resolvedIds.has('CHAR-A-V01') && resolvedIds.has('CHAR-C-V01')
      && Object.keys(rejected).length === 1 && rejected['WB-BRIDGE-V01'] === 'SECONDARY_NOT_ADOPTED',
    `已解析 ${pyRepr([...resolvedIds].sort())}｜拒绝 ${pyRepr(rejected)}`,
  )

  // 6 · P6a 草案：角色已就绪 → 状态是 review（不再是"缺卡就整卷 blocked"）
  // 源实现用 importlib 装载 `volume_outline_draft.py` 并检查它转发的 `build_draft`；
  // JS 侧对应的导出点是 `story-bible/draft-parts/index.js` 的 `buildDraft`。
  record(
    'P6a 草案入口可用',
    typeof buildDraft === 'function',
    '角色就绪时草案状态由 volume_outline_draft 判定（P6 需要上游 ARC/SB 来源 ID）',
  )

  // 7 · 立绘：假后端 + 明确核验记录
  const illustration = planIllustrations(storyBible, volume, { configPath: config })
  record(
    '立绘计划（本卷对象）',
    illustration.status === 'ready' && illustration.cards.length >= 2,
    `可出图 ${illustration.cards.length}｜待生成 ${illustration.write_set.length}`,
  )
  const generated = await executeIllustrationPlan(illustration, {
    root: storyBible, backend: new FakeBackend(), generatedAt: date,
  })
  record('假后端生成（逐图检查点）', generated.complete, `写入 ${generated.written.length} 张`)
  const recordPath = join(storyBible, ...RECORD_RELATIVE.split('/'))
  const recordPayload = readJsonFile(recordPath).value
  // 读 **`records`**，不读 `entries`。`records` 是 `schemas/illustration-records.schema.json`
  // 与 Host 的 `readIllustrationRecords` 共同认定的权威形状；`entries` 是升级前的旧形状，
  // `comfyui.js` 现在写盘时**两种都写**，那只是为了兼容尚未迁移的读者。
  // `state` 与 `verified_ref` 在两个形状里同名，所以这里是一处一词的迁移。
  for (const record_ of recordPayload.records) {
    record_.state = 'verified'
    record_.verified_ref = '自检-核验记录'
  }
  // 原子写：自检写到一半崩掉会留下一份被截断的立绘记录，而下一次自检会把它读成
  // 「结构非法」—— 一个自检工具自己制造出来的失败。
  atomicWriteText(recordPath, jsonDumps(recordPayload))
  const audit = auditIllustrations(storyBible, volume, {
    configPath: config, requiredIds: ['CHAR-A-V01', 'CHAR-B-V01'],
  })
  const codes = new Set(audit.findings.map((item) => item.code))
  record(
    '立绘审计（生成 ≠ 核验；未检查项如实声明）',
    !codes.has('ILLUSTRATION_UNVERIFIED') && Boolean(audit.coverage.not_checked.length),
    audit.coverage.not_checked.join('、'),
  )

  // 8 · 交接签发与时效
  const signed = signHandoff(storyBible, volume, { branch: 'main', createdAt: date })
  record(
    '交接签发（要求 required 全部有核验立绘）',
    signed.ok,
    signed.issues.map((item) => item.code).join('；') || 'ready',
  )
  const handoffFile = join(storyBible, '_meta', '交接记录', `${volume}.json`)
  mkdirSync(dirname(handoffFile), { recursive: true })
  /** @type {Record<string, unknown>} */
  const handoffPayload = {}
  for (const [key, value] of Object.entries(signed.payload)) {
    if (key !== 'issues') handoffPayload[key] = value
  }
  writeFileSync(handoffFile, jsonDumps(handoffPayload), 'utf8')
  const verified = verifyHandoff(storyBible, volume)
  record('交接时效校验（fresh）', verified.ready, '无失配')

  const cardAPath = join(storyBible, 'characters', volume, 'CHAR-A-V01.md')
  writeFileSync(cardAPath, readFileSync(cardAPath, 'utf8') + '\n- 记忆点补充：左手旧伤\n', 'utf8')
  const stale = verifyHandoff(storyBible, volume)
  record(
    '交接时效校验（改一张角色卡后失效）',
    !stale.ready && stale.issues.some((item) => item.code === 'HANDOFF_STALE'),
    stale.stale.join('、'),
  )
  // 还原，供后续步骤使用
  writeFileSync(
    cardAPath,
    readFileSync(cardAPath, 'utf8').replace('\n- 记忆点补充：左手旧伤\n', ''),
    'utf8',
  )

  // 9 · 创作侧：配置进入最终消息 + 目标卷作用域硬资格
  const compiler = await loadMakerModule('runtime/compiler.js')
  const promptRenderer = await loadMakerModule('runtime/prompt-renderer.js')

  mkdirSync(join(project, 'memory', 'state'), { recursive: true })
  writeFileSync(join(project, 'memory', 'state', 'current.md'), '# 当前状态\n\n截至章节：1\n', 'utf8')
  const foreign = join(storyBible, 'characters', 'volume-02', 'CHAR-A-V02.md')
  mkdirSync(dirname(foreign), { recursive: true })
  writeFileSync(foreign, cardText({
    objectId: 'CHAR-A-V02',
    entityId: 'CHAR-A',
    volume: 'volume-02',
    name: '甲（第二卷）',
    date,
    goal: '第二卷目标',
  }), 'utf8')
  const request = {
    version: 1,
    chapter: 2,
    pov: [{ id: 'CHAR-A-V01' }],
    objective: '推进',
    history: 1,
    budget_tokens: 0,
    volume_id: volume,
    cast: [{ id: 'CHAR-A-V01' }, { id: 'CHAR-A-V02' }, { id: 'CHAR-A' }],
  }
  const packet = compiler.compileContext(project, request)
  const canon = new Set((packet.canon ?? []).map((item) => String(item.id)))
  record(
    '创作侧目标卷作用域过滤',
    !canon.has('CHAR-A-V02'),
    `canon=${pyRepr([...canon].sort())}｜排除第二卷对象`,
  )
  const bundle = promptRenderer.renderPromptBundle(
    packet,
    { chapter: 2, immediate_goal: '站稳脚跟', scene_beats: ['试探'] },
    { model: 'selfcheck-model', requestId: 'SELF-1', budgetTokens: 0 },
  )
  const wire = bundle.envelope.messages.map((message) => message.content).join('\n')
  record(
    '作者配置进入最终消息',
    wire.includes('作者创作约束') && wire.includes('明确关闭'),
    `prompt_hash=${String(bundle.envelope.prompt_hash).slice(0, 12)}…`,
  )

  // 10 · 卷末状态包 → 第二卷角色准备
  const makerExporter = await loadMakerModule('commands/export-volume-end-state.js')
  const exported = await makerExporter.runExportVolumeEndState(
    [project, '--volume', volume, '--date', date, '--execute'], {},
  )
  const stateFile = join(project, 'memory', 'exports', `${volume}-end-state.json`)
  record(
    '卷末状态包导出（已提交状态）',
    exported.exitCode === 0 && isFile(stateFile),
    toPosix(stateFile),
  )
  const basis = resolveStateBasis(readJsonFile(stateFile).value, {
    volume: 'volume-02', previousVolume: volume,
  })
  record(
    '状态依据判定',
    basis.ok && basis.state_basis === 'committed-ending',
    `${basis.state_basis}｜截止第 ${basis.committed_through} 章`,
  )

  const plan2 = planVolumeCharacters(storyBible, { volume: 'volume-02', statePackage: stateFile })
  /** @type {Record<string, string>} */
  const targets = {}
  for (const role of plan2.roles) targets[role.entity_id] = role.target_path
  record(
    '第二卷角色准备（各自的本卷对象路径）',
    plan2.status === 'review' && targets['CHAR-A'] === 'characters/volume-02/CHAR-A-V02.md',
    `required ${plan2.required.length}｜${targets['CHAR-A']}`,
  )

  return steps
}

/**
 * 判断路径是否是普通文件。
 * @param {string} path - 路径。
 * @returns {boolean} 是否存在且为文件。
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * 路径的 POSIX 形式（仅用于人类可读的 detail）。
 * @param {string} value - 路径。
 * @returns {string} POSIX 形式。
 */
function toPosix(value) {
  return String(value).split('\\').join('/')
}

/**
 * Python `repr()` 的等价文本。
 *
 * 自检的 `detail` 是**给人读的字符串**，源实现里有几处直接把 `sorted(...)`、字典与
 * 结果对象插进 f-string，插进去的是 `repr()`；用 JSON 渲染会得到不同的引号与分隔符，
 * 因此这里逐项复刻（列表 `['a', 'b']`、字典 `{'a': 'b'}`、字符串单引号、`None`）。
 *
 * @param {unknown} value - 值。
 * @returns {string} repr 文本。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return `[${value.map((item) => pyRepr(item)).join(', ')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value)
    return `{${entries.map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`).join(', ')}}`
  }
  const text = String(value)
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'"
  let out = quote
  for (const character of text) {
    if (character === '\\') out += '\\\\'
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (character === quote) out += `\\${character}`
    else out += character
  }
  return `${out}${quote}`
}

/** 命令名与 usage：两者都是 argparse 为源脚本 `joint_selfcheck.py` 生成的原文。 */
const PROG = 'joint_selfcheck.py'
const USAGE = 'usage: joint_selfcheck.py [-h] [--json] [--date DATE] [--keep KEEP]'

/** 参数声明。 */
const SPECS = [
  flag('--json', { name: 'as_json' }),
  option('--date', { default: '2026-09-13', help: '自检里的日期（ISO，保证可复现）' }),
  option('--keep', { default: null, help: '把自检项目留在该目录（默认用临时目录并在结束时清理）' }),
]

/**
 * 两技能联合端到端自检。
 *
 * 退出码：0 = 全部步骤通过；1 = 有步骤失败或未跑任何步骤；2 = 参数错误。
 * 副作用：只在临时目录（或 `--keep` 指定目录）内写入，**不碰任何真实项目**。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口（保留以对齐命令契约）。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果；
 *   `data` 是 `{steps, passed}`。
 */
export async function runJointSelfcheck(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const asJson = parsed.values.as_json === true
  const date = parsed.values.date
  const keep = parsed.values.keep

  /** @type {Array<{step: string, ok: boolean, detail: string}>} */
  let steps = []
  let temporary = null
  try {
    let root
    if (keep !== null && keep !== undefined) {
      root = String(keep)
      mkdirSync(root, { recursive: true })
    } else {
      root = mkdtempSync(join(tmpdir(), 'dsh-selfcheck-'))
      temporary = root
    }
    steps = await run(root, { date })
  } catch (error) {
    if (error instanceof SelfCheckFailed) {
      steps = [...steps, { step: '终止', ok: false, detail: error.message }]
    } else {
      steps = [...steps, {
        step: '终止',
        ok: false,
        detail: `${error?.name ?? typeof error}: ${error instanceof Error ? error.message : String(error)}`,
      }]
    }
  } finally {
    if (temporary !== null) {
      try {
        rmSync(temporary, { recursive: true, force: true })
      } catch {
        // 临时区清理失败不影响自检结论。
      }
    }
  }

  const rendered = report(steps, { asJson })
  const exitCode = steps.length > 0 && rendered.passed ? 0 : 1
  return commandResult({
    exitCode,
    stdout: rendered.stdout,
    data: { steps, passed: rendered.passed },
  })
}
