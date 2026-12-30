/**
 * 在空项目中安全初始化 Story Bible 骨架。
 *
 * 源实现：`novel-setting-skill/scripts/story_bible/bootstrap.py`。
 *
 * 本模块有两副面孔，刻意分开：
 *
 * - {@link buildPlan} 是**只读**的：同样的根目录永远得到同样的计划（含 `plan_digest`），
 *   不创建任何目录或文件，用于在写入前把"将要建什么"交给作者确认。
 * - {@link bootstrap} 是**写入器**，且带门：`execute !== true` 直接拒绝。这是"只在作者
 *   确认后写入"的唯一开关，任何调用方都绕不过去——它不接受 `undefined` 作为"默认执行"。
 *
 * 骨架内容里的 `__CONTRACT_VERSION__` 占位符在 {@link filesToCreate} 里替换成
 * `object_paths.CONTRACT_VERSION`：版本号只有**一个**定义处，骨架模板里写死数字会让
 * "升版本"变成一次手工搜替换，漏一处的后果是同一份新库里出现两个不同的契约版本。
 *
 * 行为差异（有意，必须知道）：
 *
 * - 最终文件用 `openSync(..., 'wx')` 排他创建；目标在预览后被并发创建时不会被覆盖。
 * - 源实现回滚时按 `sha256` 复核每个已写文件；这里同样复核，且额外复核 `isReparsePoint`，
 *   防止"执行期间被替换成链接"的文件被误删。
 *
 * @module story-bible/bootstrap
 */

import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

import { digestJson, sha256FileSync } from '../lib/hashing.js'
import { isReparsePoint, resolveProjectPathWithin } from '../lib/paths.js'
import { CONTRACT_VERSION } from './object-paths.js'

/**
 * 初始化未通过安全门禁。
 *
 * 源实现是 `class BootstrapError(Exception)`（不是 `ValueError`）：命令入口
 * （`commands/bootstrap-story-bible.js`）按 `BOOTSTRAP_BLOCKED: <原因>` 报告并给退出码 2。
 */
export class BootstrapError extends Error {
  /**
   * @param {string} message - 中文原因，逐字保留源实现文案。
   */
  constructor(message) {
    super(message)
    this.name = 'BootstrapError'
  }
}

/**
 * 骨架目录清单（相对 `<项目根>/story-bible/`）。
 *
 * 分卷清单是本卷采用与有效对象选择的权威；交接记录是 maker 正式写作的凭据；
 * 导入批次保存酒馆多对象拆分的审阅与覆盖证据。
 *
 * @type {ReadonlyArray<string>}
 */
export const DIRECTORIES = Object.freeze([
  '_meta/templates',
  '_meta/卷纲生成记录',
  '_meta/阶段生成记录',
  // 分卷清单是本卷采用与有效对象选择的权威；交接记录是 maker 正式写作的凭据；
  // 导入批次保存酒馆多对象拆分的审阅与覆盖证据。
  '_meta/分卷清单',
  '_meta/交接记录',
  '_meta/导入批次',
  'project',
  'world',
  'characters',
  'characters/volume-01',
  'factions',
  'locations',
  'items',
  'plot',
  'volumes',
  '_sources',
])

/** 本模块所在目录（源实现的 `Path(__file__).resolve().parent`）。 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

/** 包根：`<包>/src/story-bible` → `<包>`。 */
const PACKAGE_ROOT = join(MODULE_DIR, '..', '..')

/** 仓库根：技能正文（`skills/`）与 `packages/` 并列的那一层，即 `<技能>`。 */
const REPOSITORY_ROOT = join(PACKAGE_ROOT, '..', '..')

/** 模板目录相对技能根的位置。 */
const TEMPLATE_RELATIVE = Object.freeze(['skills', 'novel-setting', 'assets', 'templates'])

/**
 * 技能内置模板目录 `skills/novel-setting/assets/templates/`。
 *
 * 源实现取 `Path(__file__).resolve().parents[2]`，那是**创作侧**的
 * `<技能>/scripts/story_bible/`；移植后源仓库布局里等价的基准是 `<技能>`（`packages/`
 * 的同级），也就是 {@link skillTemplatesDir} 的首选候选。本常量保存这个**稳定默认值**
 * （即使目录不存在也照原样返回），{@link filesToCreate} 在它不命中时才回退到「包根布局」，
 * 与 `comfyui.js` 的 `skillConfigPath()` 用同一条约定。
 * @type {string}
 */
export const TEMPLATE_SOURCE = join(REPOSITORY_ROOT, ...TEMPLATE_RELATIVE)

/**
 * 定位技能内置模板目录：先按源仓库布局，再按"包内自带技能正文"的安装布局。
 *
 * 包内布局是安装脚本把包放到技能根下时的形态；本仓工作区里 `skills/` 与 `packages/`
 * 并列，因此第一次调用就会命中源仓库布局。两个候选都不存在时返回首选候选，让
 * "模板目录缺失"保持可诊断（错误文案里看到的是期望位置）。
 * @returns {string} 模板目录绝对路径。
 */
function skillTemplatesDir() {
  const candidates = [
    join(REPOSITORY_ROOT, ...TEMPLATE_RELATIVE),
    join(PACKAGE_ROOT, ...TEMPLATE_RELATIVE),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]
}

/**
 * 骨架内容：相对路径 → 文本。
 *
 * `__CONTRACT_VERSION__` 是占位符，见 {@link filesToCreate}。
 * @type {Readonly<Record<string, string>>}
 */
export const FILES = Object.freeze({
  '索引.md': `---
id: SB-INDEX
type: story-bible-index
status: draft
last_reviewed: YYYY-MM-DD
---

# Story Bible

## 使用边界

本目录保存 Story Bible 的计划、规范和待决定内容。

## 目录地图

- \`_meta/\`：契约、术语、决策、ID 登记和模板
- \`_meta/创作配置.json\`：作者创作约束的**唯一权威**（档位、频率、解释版本与确认依据）
- \`_meta/实体登记表.json\`：\`entity_id\` 与别名/旧 ID 映射的权威
- \`_meta/分卷清单/\`：本卷 required / candidate / excluded 角色与有效对象选择
- \`_meta/交接记录/\`：正式写作交接凭据（含配置、角色、立绘与审计摘要）
- \`project/\`：作品定位与整书架构
- \`world/\`、\`plot/\`、\`factions/\`、\`locations/\`、\`items/\`：实体卡
- \`characters/volume-NN/\`：**角色正文卡的唯一落点**（根目录只承担容器作用）
- \`volumes/\`：按卷组织的细纲
- \`_sources/\`：原始资料只读归档

## 按任务加载

- 初始化/迁移：先读取 \`_meta/契约.md\` 和 skill 的迁移协议
- 增量编辑：读取目标文件及直接依赖
- 审计：运行结构、来源和叙事审计命令

## 当前状态

Story Bible 已初始化；模板已就位，尚无已确认内容。
`,
  '_meta/契约.md': `# Story Bible 专属契约

- Story Bible 保存计划、规范和待决定内容。
- 空源文件不得被推断或补写成既定设定。
- 同一条可变规则、数字或实体只保留一个权威定义。
- 任何增量编辑先生成变更计划；作者确认摘要后才能执行。
- \`_sources/\` 只在确认的迁移中首次归档，归档后只读。

## 对象身份与分卷契约

- 角色首次创建即写入 \`characters/volume-01/\`；\`characters/\` 根目录只承担容器作用，
  不放可供写作消费的角色正文卡。每卷开始前为该卷需要的**全部**角色生成本卷状态卡，
  包括需要继续使用的角色副卡。
- 三个维度必须分开写：\`type\`（目录与字段结构）、\`card_tier\`（权威层级）、
  \`scope\` + \`volume\`（时间范围）。
- \`id\` 是文件对象的唯一 ID（如 \`CHAR-A-V01\`），全库不得重复；
  \`entity_id\` 是跨卷不变的稳定实体 ID（如 \`CHAR-A\`），只是**引用**。
  身份的权威在 \`_meta/实体登记表.json\`，卡片不得自建或改变身份。
- \`derived_from\` 只表示来源沿革，不触发旧卷正文加载；需要加载的依赖写 \`depends_on\`。
- 每个 \`entity_id + volume\` 只允许一个有效角色状态对象；冲突必须明确保留一个，
  不能按路径顺序选首项。
- 本卷采用与有效对象选择以 \`_meta/分卷清单/volume-NN.json\` 为准，
  且必须能从文件系统实际重新校验（自报 \`ready\` 不作数）。
- 作者创作约束（档位、频率等）以 \`_meta/创作配置.json\` 为唯一权威；
  其中可读说明由它生成，不允许 JSON 与 Markdown 同时被当作可独立编辑的权威。
`,
  '_meta/ID登记表.md': `# ID 登记表

## 命名空间

| 前缀 | 对象 |
|---|---|
| \`SB-\` | Story Bible 元数据 |
| \`WB-\` | 世界领域与规则 |
| \`CHAR-\` | 人物 |
| \`FAC-\` | 势力 |
| \`LOC-\` | 地点 |
| \`ITEM-\` | 物品、能力或技术 |
| \`ARC-\` | 剧情线 |
| \`VOL-\` | 卷 |

## 当前登记

尚无已登记对象。
`,
  '_meta/决策记录.md': `# 设计决策记录

## 初始化

- 日期：YYYY-MM-DD
- 决策：创建 Story Bible 目录骨架，保留空状态。
- 原因：先建立可审计边界，不从空源文件推断内容。
`,
  '_meta/变更计划协议.md': `# 变更计划协议

增量编辑、交接和创新会话都必须先形成机器可读变更计划。计划至少包含
\`scope\`、\`read_set\`、\`write_set\`、\`change_set\`、\`approval_required\`、
\`approval\`、\`validation\` 和 \`plan_digest\`。

计划默认只读，\`approval.status\` 初始为 \`pending\`。作者确认当前
\`plan_digest\` 后，执行器仍需重新校验摘要、路径和宿主权限。禁止写入
\`story-bible/_sources/\`。

## 执行

批准后的计划由 \`scripts/apply_story_bible_plan.py\` 执行，不要手工逐个写文件。

可执行动作集只有四个，且**只处理确定性事项**（路径、ID、来源、版本、覆盖集合、
确认摘要与状态转换）：

| 操作 | 语义 |
|---|---|
| \`write-file\` | 写入**已渲染好的完整内容**（角色卡、世界卡、清单等），必须携带 \`content\` 与 \`content_digest\` |
| \`merge-json\` | 对既有 JSON 做受限合并（\`set\` / \`append\` / \`append_unique_by\`） |
| \`append-generation-record\` | 由计划字段确定性生成阶段生成记录（含实际写出的文件摘要） |
| \`update-progress\` | 确定性更新 \`_meta/建库进度.json\` 的阶段状态 |

它**不接受**任意 shell 命令，也**不接受**没有渲染内容的粗粒度 upsert：角色识别、语义拆分、
改编与逐卷重写仍需要模型或作者审阅，不能伪装成脚本能可靠完成。来源首次归档仍由专用流程处理。

顺序固定为"正文内容 → 生成记录 → 阶段进度"，\`complete\` 最后写；中途失败留下 \`partial\`
状态与已写/未写清单，可用 \`--recover\` 查看、\`--rollback\` 回滚、\`--resume\` 续跑。
`,
  '_meta/创作配置.json': `{
  "schema_version": 1,
  "policy_id": "POLICY-MAIN",
  "revision": 1,
  "status": "unresolved",
  "enabled": null,
  "level_catalog_version": null,
  "level_catalog_digest": null,
  "level_catalog_ref": null,
  "level": {"start": null, "ceiling": null},
  "cadence": {
    "label": null,
    "metric": null,
    "window": {"kind": null, "size": null},
    "target": {"min": null, "max": null}
  },
  "confirmation_ref": null,
  "overrides": []
}
`,
  '_meta/实体登记表.json': `{
  "schema_version": 1,
  "contract_version": __CONTRACT_VERSION__,
  "entities": []
}
`,
  '_meta/分卷清单/volume-01.json': `{
  "schema_version": 1,
  "contract_version": __CONTRACT_VERSION__,
  "volume": "volume-01",
  "state_basis": "initial",
  "roles": [],
  "unresolved": [
    {
      "topic": "required 角色集合尚未建立",
      "action": "P2 完成后由脚本按实体登记表与卷纲写入本卷 required / candidate / excluded 清单"
    }
  ]
}
`,
  '_meta/篇幅规划.md': `# 篇幅规划

## 默认（待作者一次性确认）

- 整书卷数：8 卷
- 每卷章数：120 章（全书 960 章）
- 每卷单元数：8 个
- 每单元章数：15 章

> 创作开始（P0）只向作者确认一次；确认后作为整书默认，后续卷/单元沿用，不逐卷、逐单元重复询问。

## 作者确认

- 状态：open
- 说明：以上为默认假设；作者可在 P0 一次性调整整书卷数、每卷章数或每单元章数。
`,
  '_meta/建库进度.json': `{
  "version": 1,
  "contract_version": __CONTRACT_VERSION__,
  "workflow": "bootstrap-playbook",
  "current_phase": "P0",
  "last_completed_phase": null,
  "phases": {
    "P0": {"status": "active", "artifacts": [], "blocking_questions": []},
    "P1": {"status": "locked", "artifacts": [], "blocking_questions": []},
    "P2": {"status": "locked", "artifacts": [], "blocking_questions": []},
    "P3": {"status": "locked", "artifacts": [], "blocking_questions": []},
    "P4": {"status": "locked", "artifacts": [], "blocking_questions": []},
    "P5": {"status": "locked", "artifacts": [], "blocking_questions": []},
    "P6": {"status": "locked", "artifacts": [], "blocking_questions": [], "subphases": {
      "P6a": {"status": "locked", "artifacts": []},
      "P6b": {"status": "locked", "artifacts": []},
      "P6c": {"status": "locked", "artifacts": []},
      "P6d": {"status": "locked", "artifacts": []}
    }}
  },
  "open_decisions": [],
  "conflicts": [],
  "last_confirmed_digest": null
}
`,
})

/**
 * 建库之后的引导阶段清单，随计划与结果一起返回。
 *
 * 字段名照抄源实现（`phase` / `mode` / `target` / `description` / `artifacts` / `exit_gate`）。
 * @type {ReadonlyArray<{phase: string, mode: string, target: string, description: string, artifacts: string[], exit_gate: string}>}
 */
export const NEXT_STEPS = Object.freeze([
  Object.freeze({
    phase: 'P0',
    mode: 'incremental-edit',
    target: 'story-bible/project/作品定位.md',
    description: '询问并记录题材、目标读者、篇幅、语气等 P0 门槛字段，并按 P0 提问流程完成作者边界确认；未回答项保持 open。',
    artifacts: Object.freeze(['project/作品定位.md']),
    exit_gate: '能用一句话描述作品类别和读者对象；未知项保持 draft。',
  }),
  Object.freeze({
    phase: 'P1',
    mode: 'incremental-edit',
    target: 'story-bible/plot/读者承诺账本.md',
    description: '提炼一句话卖点、读者体验和首个可兑现钩子。',
    artifacts: Object.freeze(['project/作品定位.md', 'plot/读者承诺账本.md']),
    exit_gate: '核心承诺可被事件或场景验证。',
  }),
  Object.freeze({
    phase: 'P2',
    mode: 'innovation',
    target: 'story-bible/characters/volume-01/',
    description: '围绕主角目标、缺口、阻力、赌注与不可逆代价建立故事引擎；'
      + '角色首次创建即写入 characters/volume-01/，并同步本卷分卷清单。',
    artifacts: Object.freeze(['characters/volume-01/', 'factions/', 'plot/冲突博弈卡模板.md']),
    exit_gate: '目标、阻力、代价形成可运行闭环；每个 required 实体在本卷恰好一个有效角色对象。',
  }),
  Object.freeze({
    phase: 'P3',
    mode: 'incremental-edit',
    target: 'story-bible/world/',
    description: '建立世界规则、资源循环、能力限制和势力后果。',
    artifacts: Object.freeze(['world/', 'items/', 'factions/']),
    exit_gate: '关键规则都有边界、代价和可观察后果。',
  }),
  Object.freeze({
    phase: 'P4',
    mode: 'incremental-edit',
    target: 'story-bible/plot/总纲.md',
    description: '把故事引擎组织成结局方向、阶段目标、转折和升级节奏。',
    artifacts: Object.freeze(['plot/总纲.md', 'plot/']),
    exit_gate: '主线具备开始状态、关键转折、阶段完成条件和代价。',
  }),
  Object.freeze({
    phase: 'P5',
    mode: 'incremental-edit',
    target: 'story-bible/plot/',
    description: '维护谜团、伏笔、读者承诺、升级、资源与冲突账本。',
    artifacts: Object.freeze(['plot/']),
    exit_gate: '账本引用可解析，叙事审计无阻塞项。',
  }),
  Object.freeze({
    phase: 'P6',
    mode: 'handoff',
    target: 'story-bible/volumes/',
    description: '形成第一卷节拍、单元剧情卡和章节卡，并整理 Story Bible 内部的最小上下文包。',
    artifacts: Object.freeze(['volumes/', 'context-pack.json']),
    exit_gate: '上下文包无缺失依赖，内部交接记录列出冲突、未决项和写入边界。',
  }),
])

/**
 * `NEXT_STEPS` 的可写副本（返回值会被调用方序列化成 JSON）。
 * @returns {Array<object>} 深拷贝，字段顺序与源实现一致。
 */
function nextStepsCopy() {
  return NEXT_STEPS.map((step) => ({
    phase: step.phase,
    mode: step.mode,
    target: step.target,
    description: step.description,
    artifacts: [...step.artifacts],
    exit_gate: step.exit_gate,
  }))
}

/**
 * 归一行尾为 LF（等价 `Path.write_text(..., newline="\n")` 的翻译结果）。
 * @param {string} text - 原文。
 * @returns {string} 只含 `\n` 的文本。
 */
function normalizeLf(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/**
 * 按源实现的排序键比较两个相对路径。
 *
 * **等价点（实测，别改）**：源实现 `_files_to_create()` 的字典键是 **`str`**，两批键的
 * 分隔符**不一致**：
 *
 * - 骨架那批来自 `FILES` 的字面量，是 `/`（`_meta/决策记录.md`）；
 * - 模板那批来自 `Path("_meta/templates") / path.name`，`str()` 之后是**原生分隔符 `\`**
 *   （`_meta\templates\世界领域卡模板.md`）。
 *
 * `sorted(files)` 直接排这些字符串，于是 `_meta/决策记录.md` 与
 * `_meta\templates\…` 由 `/`(0x2F) 与 `\`(0x5C) 分出先后：`/` < `\`，所以"决策记录"
 * 排在模板**前**面。若这里把两侧统一换成 `/` 或统一换成 `\`，次序都会翻转，整份
 * `write_set` 与源实现错位、`plan_digest` 随之不同——所以比较键必须**原样**用各键自己的
 * 分隔符（见 {@link filesToCreate}：模板键带 `\`，骨架键带 `/`）。
 * @param {string} left - 相对路径（各键保持自己的分隔符）。
 * @param {string} right - 相对路径（各键保持自己的分隔符）。
 * @returns {number} 负数 / 0 / 正数。
 */
function compareRelativePaths(left, right) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/**
 * 按 POSIX 形式拼接相对路径（等价 `Path(a) / b` 后 `as_posix()`）。
 * @param {string} base - 相对基准，`''` 表示无前缀。
 * @param {string} name - 追加的片段。
 * @returns {string} POSIX 形式相对路径。
 */
function posixJoin(base, name) {
  return base === '' ? name : `${base}/${name}`
}

/**
 * 把绝对路径转成 POSIX 形式（等价 `Path.as_posix()`）。
 *
 * Windows 上 `path.resolve()` 用 `\` 分隔，源实现用 `Path(...).as_posix()` 转成 `/`，
 * 计划里的 `root` 与 `write_set` 都必须是 `/`，否则 `plan_digest` 与源实现不同。
 * @param {string} absolute - 绝对路径。
 * @returns {string} POSIX 形式。
 */
function posixForm(absolute) {
  return isAbsolute(absolute) ? absolute.split(sep).join('/') : absolute
}

/**
 * 取相对路径（等价 `path.relative_to(root).as_posix()`）。
 *
 * 两侧以同一个 `resolve()` 结果派生，因此相对化必然成功；这里不做越界校验，
 * 与源实现一致（越界会抛 `ValueError`，由调用方看见）。
 * @param {string} root - 项目根绝对路径。
 * @param {string} absolute - 目标绝对路径。
 * @returns {string} POSIX 形式相对路径。
 */
function relativeToPosix(root, absolute) {
  return relative(root, absolute).split(win32.sep).join('/')
}

/**
 * `Path.is_dir()` 的安全版本（路径不存在时返回 false，不抛异常）。
 * @param {string} candidate - 路径。
 * @returns {boolean} true 表示是目录。
 */
function safeIsDirectory(candidate) {
  try {
    return statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

/**
 * 目录是否不存在或为空。
 *
 * 等价 `not path.exists() or not any(path.iterdir())`：不存在的目录按"空"处理
 * （源实现里 `any(path.iterdir())` 只在 `exists()` 为真时才求值；JS 侧显式挡一层，
 * 避免 `readdirSync` 对不存在的路径抛 `ENOENT`）。
 * @param {string} directory - 目录路径。
 * @returns {boolean} true 表示可以安全地在其中初始化。
 */
function missingOrEmptyDir(directory) {
  if (!existsSync(directory)) return true
  try {
    return readdirSync(directory).length === 0
  } catch {
    // 读不动就当非空：初始化是破坏性动作，宁可拒绝。
    return false
  }
}

/**
 * Revalidate one output path beneath the project and create its parent directories
 * one component at a time. This narrows symlink/reparse check-use windows without
 * claiming protection from a hostile same-user process replacing paths between syscalls.
 */
function ensureOutputDirectory(root, relativePath, createdDirs, options) {
  const parts = relativePath.split(/[\\/]/u).filter(Boolean)
  let current = ''
  for (const part of parts) {
    current = current === '' ? part : join(current, part)
    const checked = resolveProjectPathWithin(root, current, 'write')
    if (checked.ok !== true) throw new BootstrapError(checked.reason || `输出路径不安全：${current}`)
    options.beforeCheckDirectory?.(checked.absolute)
    if (existsSync(checked.absolute)) {
      let stat
      try { stat = lstatSync(checked.absolute) } catch { throw new BootstrapError(`无法检查目录：${checked.absolute}`) }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new BootstrapError(`初始化目录不是普通目录或是链接：${checked.absolute}`)
      }
      continue
    }
    try {
      mkdirSync(checked.absolute)
      createdDirs.push(checked.absolute)
    } catch (error) {
      if (error?.code === 'EEXIST') throw new BootstrapError(`初始化目录在写入期间发生变化：${checked.absolute}`)
      throw error
    }
  }
}

/** Exclusively create a final file and record only the file this process opened. */
function createOutputFile(path, text, createdFiles) {
  let fd
  try {
    fd = openSync(path, 'wx')
  } catch (error) {
    if (error?.code === 'EEXIST') {
      const blocked = new BootstrapError(`初始化目标已存在，拒绝覆盖：${path}`)
      blocked.code = 'PROJECT_INITIALIZATION_BLOCKED'
      throw blocked
    }
    throw error
  }
  const opened = fstatSync(fd)
  const record = { path, dev: opened.dev, ino: opened.ino, text, digest: null, size: null }
  createdFiles.push(record)
  try {
    writeFileSync(fd, text, { encoding: 'utf8' })
    record.size = fstatSync(fd).size
    closeSync(fd)
    fd = undefined
    record.digest = sha256FileSync(path)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * 读取技能模板目录里的 `*.md`，返回 `文件名 → 内容`。
 *
 * 排序键是 `(name.casefold(), name)`：README 一类大小写混排的文件在不同卷上必须同名同序，
 * 否则同一份骨架在两次初始化里得到不同的 `write_set` 顺序。
 *
 * @param {string} templateSource - 模板目录绝对路径。
 * @returns {Array<{name: string, text: string}>} 已排序的模板。
 * @throws {BootstrapError} `无法读取 skill 模板：<目录>` 或 `skill 模板目录为空：<目录>`。
 */
function readTemplates(templateSource) {
  let names
  try {
    names = readdirSync(templateSource)
  } catch {
    throw new BootstrapError(`无法读取 skill 模板：${templateSource}`)
  }
  const markdown = names.filter((name) => name.endsWith('.md'))
  markdown.sort((left, right) => {
    const leftKey = left.toLowerCase()
    const rightKey = right.toLowerCase()
    if (leftKey < rightKey) return -1
    if (leftKey > rightKey) return 1
    return left < right ? -1 : (left > right ? 1 : 0)
  })
  if (markdown.length === 0) throw new BootstrapError(`skill 模板目录为空：${templateSource}`)
  const templates = []
  for (const name of markdown) {
    const path = join(templateSource, name)
    let isFile = false
    try {
      isFile = statSync(path).isFile()
    } catch {
      isFile = false
    }
    // 源实现按 `*.md` glob 结果逐个 `read_text`，目录名以 `.md` 结尾会抛 OSError；
    // 这里跳过非文件项（不影响任何真实模板目录），保持"只复制模板文件"的语义。
    if (!isFile) continue
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      throw new BootstrapError(`无法读取 skill 模板：${templateSource}`)
    }
    templates.push({ name, text })
  }
  if (templates.length === 0) throw new BootstrapError(`skill 模板目录为空：${templateSource}`)
  return templates
}

/**
 * 骨架内容 → 实际要写的文本。
 *
 * `__CONTRACT_VERSION__` 占位符在这里替换成 `object_paths.CONTRACT_VERSION`。
 *
 * @param {{templateSource?: string}} [options] - `templateSource` 仅在测试里注入模板目录。
 * @returns {Map<string, string>} 相对 POSIX 路径 → 文本；模板排在骨架文件之后但会被调用方排序。
 * @throws {BootstrapError} 模板目录缺失/为空/不可读时抛出。
 */
export function filesToCreate(options = {}) {
  const templateSource = options.templateSource ?? skillTemplatesDir()
  // 顺序照抄源实现：先骨架 `FILES`（其字面顺序），再追加模板（`(*.md)` 按 `(name.casefold(),
  // name)` 排序）。`buildPlan` 的 `sorted(files)` 依赖这个种子顺序之外的码点序，但
  // `bootstrap` 的写入顺序就是这里的顺序。
  const files = new Map()
  for (const [relativePath, content] of Object.entries(FILES)) {
    files.set(relativePath, content.replace(/__CONTRACT_VERSION__/g, String(CONTRACT_VERSION)))
  }
  for (const template of readTemplates(templateSource)) {
    // 模板键在源实现里是 `Path("_meta/templates") / path.name`，`str()` 后带**原生分隔符**
    // `\`；`buildPlan` 的 `sorted(files)` 直接排这些键，所以分隔符的差异会影响次序。
    // 这里照抄：模板键用本机分隔符。
    files.set(posixJoin('_meta/templates', template.name).split('/').join(sep), template.text)
  }
  return files
}

/**
 * 归一到 POSIX 形式的本地路径（等价 `Path(root).resolve()`）。
 * @param {unknown} root - 传入的项目根。
 * @returns {string} 绝对路径；值不可解释为路径时原样返回。
 */
function resolvePathLike(root) {
  try {
    return resolve(String(root))
  } catch {
    return String(root)
  }
}

/**
 * 构建确定性、只读的初始化计划。
 *
 * 计划里**没有**任何"是否已确认"的字段：确认由调用方（命令入口 + 作者）完成，
 * `safe_to_execute` 只回答"目标目录现在能不能安全写"。
 *
 * @param {unknown} root - 项目根目录（骨架建到 `<项目根>/story-bible/`）。
 * @param {{templateSource?: string}} [options] - `templateSource` 仅在测试里注入模板目录。
 * @returns {{version: number, mode: string, root: string, story_bible: string,
 *   story_bible_exists: boolean, write_set: string[], change_set: Array<{path: string, action: string}>,
 *   next_steps: Array<object>, safe_to_execute: boolean,
 *   issues: Array<{code: string, path: string, message: string}>, validation: string[], plan_digest: string}}
 *   计划对象；`safe_to_execute` 为 false 时 `issues` 非空。**无副作用**。
 */
export function buildPlan(root, options = {}) {
  const resolvedRoot = resolvePathLike(root)
  const storyBible = join(resolvedRoot, 'story-bible')
  const issues = []
  if (!existsSync(resolvedRoot) || !safeIsDirectory(resolvedRoot)) {
    issues.push({ code: 'ROOT_MISSING', path: posixForm(resolvedRoot), message: '项目根目录不存在' })
  }
  if (isReparsePoint(storyBible)) {
    issues.push({ code: 'STORY_BIBLE_REPARSE', path: 'story-bible', message: 'story-bible 不能是符号链接或 Junction' })
  }
  const storyBibleExists = existsSync(storyBible)
  if (storyBibleExists && !safeIsDirectory(storyBible)) {
    issues.push({ code: 'STORY_BIBLE_NOT_DIRECTORY', path: 'story-bible', message: 'story-bible 已存在但不是目录' })
  } else if (storyBibleExists && !missingOrEmptyDir(storyBible)) {
    issues.push({ code: 'STORY_BIBLE_NON_EMPTY', path: 'story-bible', message: '目标目录非空，拒绝覆盖' })
  }
  const layoutBlocks = issues.some(
    (item) => item.code === 'STORY_BIBLE_NON_EMPTY' || item.code === 'STORY_BIBLE_NOT_DIRECTORY',
  )
  const files = safeIsDirectory(resolvedRoot) && !layoutBlocks ? filesToCreate(options) : new Map()
  // 源实现是 `sorted(files)`：排序键是 `str`，模板批带原生 `\`（见 {@link compareRelativePaths}）；
  // `write_set` 里再把分隔符归一成 `/`（`relative.replace('\\', '/')`）。
  const writeSet = [...files.keys()]
    .sort(compareRelativePaths)
    .map((relativePath) => `story-bible/${relativePath.split('\\').join('/')}`)
  const plan = {
    version: 1,
    mode: 'bootstrap',
    root: posixForm(resolvedRoot),
    story_bible: 'story-bible',
    story_bible_exists: storyBibleExists,
    write_set: writeSet,
    change_set: writeSet.map((path) => ({ path, action: 'create' })),
    next_steps: nextStepsCopy(),
    safe_to_execute: issues.length === 0,
    issues,
    validation: [
      'python novel-setting-skill/scripts/validate_story_bible.py . --json',
      'python novel-setting-skill/scripts/audit_story_bible.py . --json',
    ],
  }
  plan.plan_digest = digestJson(plan)
  return plan
}

/**
 * 初始化 Story Bible 骨架。
 *
 * **门**：`execute !== true` 时立刻拒绝——这是"只在作者确认后写入"的强制点。调用方要
 * 先拿 {@link buildPlan} 的结果给作者看并确认，再带 `execute: true` 回来。
 *
 * 已存在同名文件**一律拒绝覆盖**（不比对内容、不追加）；中途失败会回滚本次创建的内容：
 * 只有内容仍逐字节等于本函数写入结果的普通文件才会被删除，作者/并发动作改过的文件保留。
 *
 * 回滚的**边界**（与源实现在 Windows 上实测一致，别"顺手修"）：只回收 `createdDirs` 里
 * 记录过的目录，且只 `rmdir` 空目录。`mkdir(parents=True, exist_ok=True)` 顺带建出来的
 * 祖先目录不计入记录，所以一次失败的回滚可能留下一个空的 `story-bible/_meta`——
 * 源实现同样如此。
 *
 * @param {unknown} root - 项目根目录（骨架建到 `<项目根>/story-bible/`）。
 * @param {boolean} [execute] - 必须显式为 `true`；其它任何值都拒绝。
 * @param {{templateSource?: string, files?: Map<string, string>, beforeCreateFile?: (path: string) => void,
 *   beforeCheckDirectory?: (path: string) => void}} [options]
 *   模板与竞态钩子仅供测试使用。
 * @returns {{version: number, created: string[], directories: string[], next_steps: Array<object>}}
 *   `created` 是本次新建的**文件**（相对项目根的 POSIX 路径），`directories` 是本次新建的目录。
 * @throws {BootstrapError} 未确认（`必须显式传入 execute=True 才能初始化`）、根目录不存在、
 *   story-bible 是链接、story-bible 非空、初始化目标已存在时抛出。
 */
export function bootstrap(root, execute = false, options = {}) {
  if (execute !== true) {
    throw new BootstrapError('必须显式传入 execute=True 才能初始化')
  }
  const resolvedRoot = resolvePathLike(root)
  if (!existsSync(resolvedRoot) || !safeIsDirectory(resolvedRoot)) {
    throw new BootstrapError(`项目根目录不存在：${resolvedRoot}`)
  }
  const storyBible = join(resolvedRoot, 'story-bible')
  if (isReparsePoint(storyBible)) {
    throw new BootstrapError(`story-bible 不能是符号链接或 Junction：${storyBible}`)
  }
  if (existsSync(storyBible) && !missingOrEmptyDir(storyBible)) {
    throw new BootstrapError(`story-bible 非空，拒绝覆盖：${storyBible}`)
  }
  /** @type {string[]} */
  const createdDirs = []
  /** @type {Array<{path: string, size: number, digest: string}>} */
  const createdFiles = []
  try {
    ensureOutputDirectory(resolvedRoot, 'story-bible', createdDirs, options)
    for (const relativePath of DIRECTORIES) {
      ensureOutputDirectory(resolvedRoot, `story-bible/${relativePath}`, createdDirs, options)
    }
    const files = options.files ?? filesToCreate(options)
    for (const [relativePath, fileContent] of files.entries()) {
      const parent = dirname(relativePath)
      if (parent !== '.') ensureOutputDirectory(resolvedRoot, `story-bible/${parent}`, createdDirs, options)
      const relativeTarget = `story-bible/${relativePath.split(/[\\/]/u).join('/')}`
      const checked = resolveProjectPathWithin(resolvedRoot, relativeTarget, 'write')
      if (checked.ok !== true) throw new BootstrapError(checked.reason || `输出路径不安全：${relativeTarget}`)
      options.beforeCreateFile?.(checked.absolute)
      const checkedAgain = resolveProjectPathWithin(resolvedRoot, relativeTarget, 'write')
      if (checkedAgain.ok !== true || checkedAgain.absolute !== checked.absolute) {
        throw new BootstrapError(checkedAgain.reason || `输出路径在写入期间发生变化：${relativeTarget}`)
      }
      createOutputFile(checkedAgain.absolute, normalizeLf(fileContent), createdFiles)
    }
  } catch (error) {
    for (const item of [...createdFiles].reverse()) {
      // 保留执行期间被并发/作者动作改过的文件，只删"仍等于我写入的字节"的那些。
      try {
        const currentStat = lstatSync(item.path)
        const currentText = readFileSync(item.path, 'utf8')
        const matchesOriginal = currentStat.isFile()
          && !isReparsePoint(item.path)
          && currentStat.dev === item.dev
          && currentStat.ino === item.ino
          && (item.digest === null
            ? item.text.startsWith(currentText)
            : currentStat.size === item.size && sha256FileSync(item.path) === item.digest)
        if (matchesOriginal) unlinkSync(item.path)
      } catch {
        // 并发删除/替换不是我们要撤销的东西。
        continue
      }
    }
    const sortedDirs = [...createdDirs].sort((left, right) => {
      const leftDepth = left.split(sep).length
      const rightDepth = right.split(sep).length
      return rightDepth - leftDepth
    })
    for (const path of sortedDirs) {
      try {
        if (existsSync(path) && missingOrEmptyDir(path)) rmdirSync(path)
      } catch {
        // 目录非空或被占用：保留，让原始异常成为唯一的失败原因。
      }
    }
    throw error
  }
  return {
    version: 1,
    created: createdFiles.map((item) => relativeToPosix(resolvedRoot, item.path)),
    directories: createdDirs.map((path) => relativeToPosix(resolvedRoot, path)),
    next_steps: nextStepsCopy(),
  }
}
