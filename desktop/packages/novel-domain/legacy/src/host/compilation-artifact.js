/**
 * 一次生成的**不可变编译产物**：预览与发送消费的是同一份字节。
 *
 * ## 它修的是什么（审计 B02）
 *
 * 预览走 `compileGenerationEnvelope`（compat 预设子系统 + compat 世界书引擎），真实生成走
 * `renderPromptBundle` + `activateForGeneration`（tavern-preset 运行时）。两条路径各自
 * "看起来对"，但**没有任何东西能证明它们给出同一条请求**：
 *
 * - 预设页显示的有效参数、预算、宏展开结果，不自动代表当前章节真正发送的请求；
 * - 预览之后改预设、改世界书、改章节设计，发送时**重新计算**——作者批准的是 A，
 *   模型收到的是 B；
 * - 页面上的 `snapshotHash` 只是被展示，发送端从来没有执行过任何校验。
 *
 * `compilation-service.js` 自己就注明了这件事：`assertSameEnvelope` 尚未接入发送路径，
 * 因为 `generateDraft` 渲染的是另一个预设子系统，**没有可比对的快照**。
 *
 * ## 本模块的解法：在"产物"这一层收敛，而不是重写两套预设子系统
 *
 * 把一次生成的**编译结果**冻结成一份 Host 侧的不可变产物：
 *
 * ```text
 *   编译（一次）                      发送（每次）
 *   ─────────────                     ─────────────
 *   输入 → compileDraftRequest   →    artifact.payload ──▶ 模型
 *                ↓                          ▲
 *          buildArtifact                    │
 *                ↓                          │
 *        artifact.json  ──────── load ──────┘
 *        （snapshotHash / payloadHash）
 * ```
 *
 * - **预览**跑一次完整编译，把产物存下来，返回 `artifactId` 与两个摘要；
 * - **发送**拿到 `artifactId`，校验"输入没变、没过期、作品对得上"，然后**直接发送
 *   `artifact.payload`**——不再激活世界书、不再展开时间宏、不再重新结算预算。
 *
 * 因此"预览与请求捕获逐字节一致"是一个**结构性事实**，而不是一次抽检：发送端拿到的就是
 * 预览时落盘的那份字节。同理，"概率条目和时间宏在发送时不重算"也成立——那些求值发生在
 * 编译期，而编译在发送时根本不发生。
 *
 * ## 两个摘要回答两个不同的问题
 *
 * | 摘要 | 覆盖 | 回答 |
 * |---|---|---|
 * | `snapshotHash` | **输入**（设计、请求、预设身份、世界书身份、预算、模型） | "作者批准之后，配置被改过吗？" |
 * | `payloadHash` | **输出**（真正要 POST 的请求体） | "这次发送的，还是那份产物吗？" |
 *
 * 只比 `payloadHash` 会漏掉"配置改了但恰好渲染结果相同"的情况——作者会保留一份针对**别的
 * 配置**给出的批准。只比 `snapshotHash` 会漏掉"同一配置编译出不同请求"（非确定性）。两个
 * 都要。
 *
 * ## 不做什么
 *
 * 本模块不判断"请求内容好不好"，也不替作者做决定。它只保证一件事：**发送的那份请求，就是
 * 预览时被批准的那一份**；做不到时明确拒绝，而不是发一份"差不多"的。
 *
 * @module host/compilation-artifact
 */

import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { atomicWriteText } from '../lib/fsx.js'
import { sha256Text } from '../lib/hashing.js'
import { canonicalJson } from '../lib/json.js'
import {storeJsonTexts,restoreJsonTexts} from '../lib/content-addressed-json.js'

/** 本模块报出的稳定码。 */
export const ARTIFACT_CODES = Object.freeze({
  /** 产物不存在，或文件名不是合法的产物 id。 */
  MISSING: 'COMPILATION_ARTIFACT_MISSING',
  /** 产物文件读不出来或不是合法 JSON。 */
  CORRUPT: 'COMPILATION_ARTIFACT_CORRUPT',
  /** 产物结构不符合本模块声明的形状。 */
  INVALID: 'COMPILATION_ARTIFACT_INVALID',
  /** 产物属于**另一个作品**：不能拿 A 作品的产物去写 B 作品。 */
  PROJECT_MISMATCH: 'COMPILATION_ARTIFACT_PROJECT_MISMATCH',
  /** 产物超过有效期。 */
  EXPIRED: 'COMPILATION_ARTIFACT_EXPIRED',
  /** 输入在预览之后被改动过。 */
  SNAPSHOT_MISMATCH: 'COMPILATION_SNAPSHOT_MISMATCH',
  /** 落盘内容与 `payloadHash` 对不上：文件被改过。 */
  PAYLOAD_MISMATCH: 'COMPILATION_PAYLOAD_MISMATCH',
})

/** 产物文档格式版本。读到别的版本一律按不可用处理，而不是"尽力解释"。 */
export const ARTIFACT_VERSION = 1

/**
 * 产物默认有效期（秒）。
 *
 * 产物冻结的是**字节**，不是"作者的意图"。隔了太久之后，作品本身可能已经变了（新章提交、
 * 世界书改写），此时"发送预览时那份字节"仍然逐字节一致，但已经不是作者现在想要的东西。
 * 一小时足够覆盖"预览 → 读一遍 → 发送"的真实节奏，又短到不会让一份陈旧产物被当成有效。
 */
export const ARTIFACT_TTL_SECONDS = 3600

/** 产物文件所在的运行时目录（相对作品根）。 */
export const ARTIFACT_DIRECTORY = '.novel-runtime/compilations'

/**
 * 请求体里**结构性**的键：它们描述"这是一次什么样的调用"，不是采样参数。
 *
 * 能力过滤（审计 B03）只应作用于采样参数。把 `messages` 或 `model` 当成"后端不支持的
 * 参数"删掉，得到的是一个空请求——比不过滤更坏。
 */
export const STRUCTURAL_PAYLOAD_KEYS = Object.freeze(new Set(['model', 'messages', 'prompt', 'stream']))

/**
 * 递归冻结（含数组与普通对象）。
 *
 * 产物一旦落盘就是**只读事实**：任何持有者改了它，发送端就会发出一条与 `payloadHash`
 * 对不上的请求。深冻结让"改产物"在本进程里直接抛错，而不是留一个只在跨进程时才显形的
 * 隐患。
 *
 * @template T
 * @param {T} value - 待冻结的值。
 * @returns {T} 同一个引用。
 */
export function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  if (Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return value
}

/**
 * 取一次生成请求**将要 POST 的请求体**。
 *
 * `GenerationRequest#toPayload` 已经排除了 `metadata`（密钥族不会出线），这里只把它变成
 * 一个普通可序列化对象：产物的落盘形式必须与线上形式同源，否则"逐字节一致"就无从验证。
 *
 * `stream` 不进产物：它是**调用方式**而不是内容，适配器在 `stream()` / `generate()` 里各自
 * 设定（见 `openai-compatible-adapter.js`）。把它冻进产物会让同一条请求在流式与非流式之间
 * 无法复用。
 *
 * @param {{toPayload: (options?: object) => Record<string, unknown>}} generationRequest - 生成请求。
 * @returns {Record<string, unknown>} 线上请求体。
 */
export function payloadOf(generationRequest) {
  const payload = generationRequest.toPayload({ stream: false })
  const { stream, ...rest } = payload
  return rest
}

/**
 * 请求体的内容摘要。
 *
 * 用**固定键序**的 JSON 再哈希：`JSON.stringify` 的键序取决于对象构造顺序，同一份内容用
 * 不同顺序构造会得到不同摘要——那样这个摘要就只能证明"是同一个对象"，而我们要证明的是
 * "是同一份内容"。
 *
 * @param {Record<string, unknown>} payload - 线上请求体。
 * @returns {string} 小写十六进制 sha256。
 */
export function payloadHashOf(payload) {
  return sha256Text(canonicalJson(payload))
}

/**
 * 输入描述符的内容摘要。
 *
 * @param {Record<string, unknown>} snapshot - {@link snapshotOf} 的产物。
 * @returns {string} 小写十六进制 sha256。
 */
export function snapshotHashOf(snapshot) {
  return sha256Text(canonicalJson(snapshot))
}

/**
 * 构造一次生成的**输入描述符**。
 *
 * 它只收录"作者能在预览与发送之间改动的输入"，每一条都是**可重新观测的标识**而不是大对象：
 *
 * | 字段 | 为什么是它 |
 * |---|---|
 * | `projectId` | 换作品之后旧产物必须失效 |
 * | `request` / `design` | 章节请求与设计本身；改一个字就应当要求重新预览 |
 * | `preset` | 预设的**文件身份与内容摘要**（`preset_file` / `preset_name` / `digest`）。只记名字会漏掉"同名文件被改写"；只记摘要会漏掉"换了另一个同名预设" |
 * | `worldbook` | 参与的书、每本的内容摘要和激活设置；只记 id 会漏掉内容替换，漏掉设置则会允许用旧的扫描规则发送 |
 * | `characterFilter` | 角色名过滤**实际比对的字符串**（头像键 / 显示名）、模式与是否降级（审计 B-01）。它是激活结果的输入：预览之后改 `character_key`、或给角色卡补上头像信息，这一章注入的条目会完全不同 |
 * | `budgetTokens` / `model` / `tokenizer` | 预算、模型与分词器标识都直接改变编译结果 |
 *
 * **不收**：时钟、随机数、`recordId`。它们要么每次不同（把时间冻进哈希会让产物永远"过期"），
 * 要么与请求内容无关。时间宏的求值结果已经体现在 `payload` 里，那才是要冻结的东西。
 *
 * @param {object} input - 输入。
 * @param {string} input.projectId - 作品 id。
 * @param {unknown} input.request - 章节请求（原始对象）。
 * @param {unknown} input.chapterDesign - 章节设计（编译实际使用的那一份）。
 * @param {number|null} [input.budgetTokens] - 请求预算。
 * @param {string} [input.model] - 模型名。
 * @param {string} [input.tokenizer] - 分词器标识。
 * @param {object|null} [input.preset] - `{ file, name, digest }`；未启用预设时 `null`。
 * @param {object|null} [input.worldbook] - `{ books: [{ bookId, rawHash }], settings }`；未启用时 `null`。
 * @param {object|null} [input.characterFilter] - 角色过滤身份描述符；无身份时 `null`。
 * @returns {Record<string, unknown>} 输入描述符。
 */
export function snapshotOf(input) {
  const books = Array.isArray(input?.worldbook?.books) ? input.worldbook.books : []
  return {
    version: ARTIFACT_VERSION,
    projectId: String(input?.projectId ?? ''),
    request: input?.request ?? null,
    design: input?.chapterDesign ?? null,
    promptMode: input?.promptMode === 'strict' ? 'strict' : 'cache-first',
    // `budget_tokens = 0` 是 ContextRequest 契约里的"不设限"（见 `production.js`），
    // 预览侧把它算成 `effectiveBudget = 0`、发送侧拿到的是 `null`。两者是**同一个事实**，
    // 归一成 `null` 才不会让每一次发送都被自己的快照检查拦下。
    budgetTokens: Number.isFinite(input?.budgetTokens) && Number(input.budgetTokens) > 0
      ? Number(input.budgetTokens)
      : null,
    model: String(input?.model ?? ''),
    ...(input?.connectionSnapshot ? {connectionSnapshot:input.connectionSnapshot} : {}),
    ...(input?.unifiedSources ? {unifiedSources:input.unifiedSources} : {}),
    ...(input?.worldbookState ? {worldbookState:input.worldbookState} : {}),
    protocol: input?.protocol ?? 'chat-completion',
    textTemplate: input?.textTemplate ?? {},
    tokenizer: input?.tokenizer === null || input?.tokenizer === undefined ? null : String(input.tokenizer),
    preset: input?.preset === null || input?.preset === undefined
      ? null
      : {
        file: String(input.preset.file ?? ''),
        name: String(input.preset.name ?? ''),
        digest: String(input.preset.digest ?? ''),
        biasDigest: String(input.preset.biasDigest ?? ''),
      },
    // 排序：参与的书来自多个绑定作用域，其遍历顺序取决于磁盘上的目录顺序。不排序会让
    // 同一组书在不同次读取下得到不同摘要，"配置没变"被误判成"配置变了"。
    //
    // **空列表归一成 `null`**：预览侧从 `worldbook.enabled` 得出"没启用"，发送侧从
    // "解析出 0 本书"得出同一个事实。两条观测路径必须给出同一个描述符，否则每一次发送都
    // 会被自己的快照检查拦下——那会让整个机制看起来"永远在报配置被改动"。
    worldbook: books.length === 0
      ? null
      : {
        books: books
          .map((book) => ({ bookId: String(book?.bookId ?? ''), rawHash: String(book?.rawHash ?? '') }))
          .sort((left, right) => (left.bookId < right.bookId ? -1 : left.bookId > right.bookId ? 1 : 0)),
        settings: input?.worldbook?.settings ?? null,
      },
    // 角色名过滤实际比对的字符串（审计 B-01）。
    //
    // 同一条 `character_filtered`，在 `avatar_key` 模式下是酒馆语义，在 `display_name`
    // 模式下是降级 —— 前者说明条目真的不该进这一章，后者说明我们可能比错了字符串。作者
    // 在预览之后改了 `character_key`（或给角色卡补上头像信息），这一章注入的条目会完全
    // 不同，因此它必须进摘要：一份针对「爱丽丝」批准的产物不能被拿去生成「白鹭」。
    characterFilter: normalizeCharacterFilter(input?.characterFilter),
  }
}

/**
 * 归一角色过滤身份描述符。
 *
 * 字段集**固定**，缺项补空值：`undefined` 与 `''` 在 `JSON.stringify` 里产出不同的字节，
 * 于是"没有这个字段"会被读成"配置变了"。归一之后，预览侧与发送侧重算出的同一个身份
 * 一定得到同一个摘要。
 *
 * @param {object|null|undefined} value - 候选描述符。
 * @returns {object|null} 归一后的描述符；无身份时 `null`。
 */
function normalizeCharacterFilter(value) {
  if (value === null || value === undefined || typeof value !== 'object') return null
  return {
    characterKey: String(value.characterKey ?? ''),
    characterName: String(value.characterName ?? ''),
    mode: String(value.mode ?? 'none'),
    degraded: value.degraded === true,
    resolutionCode: String(value.resolutionCode ?? ''),
    characterId: String(value.characterId ?? ''),
    avatarKeySource: String(value.avatarKeySource ?? ''),
  }
}

/**
 * 组装一份不可变产物。
 *
 * @param {object} input - 产物内容。
 * @param {string} input.projectId - 作品 id。
 * @param {string} input.recordId - 这次生成将要使用的记录 id。
 * @param {string} input.draftId - 这次生成将要使用的草稿 id。
 * @param {Record<string, unknown>} input.snapshot - {@link snapshotOf} 的产物。
 * @param {Record<string, unknown>} input.payload - {@link payloadOf} 的产物。
 * @param {Record<string, unknown>} input.compiled - 记录需要复用的编译结果（`envelope` / `packet` / 报告 / 来源）。
 * @param {string} [input.createdAt] - 创建时刻（ISO）；缺省取当前时刻。显式传入是为了让测试可复现。
 * @param {number} [input.ttlSeconds] - 有效期秒数。
 * @returns {object} 深冻结的产物。
 */
export function buildArtifact(input) {
  const snapshotHash = snapshotHashOf(input.snapshot)
  const payloadHash = payloadHashOf(input.payload)
  const createdAt = typeof input.createdAt === 'string' && input.createdAt !== ''
    ? input.createdAt
    : new Date().toISOString()
  const ttlSeconds = Number.isFinite(input.ttlSeconds) && input.ttlSeconds > 0
    ? Number(input.ttlSeconds)
    : ARTIFACT_TTL_SECONDS
  const expiresAt = new Date(Date.parse(createdAt) + ttlSeconds * 1000).toISOString()
  // `artifactId` 由**内容**派生，不由计数器派生：同一份输入编译两次会得到同一个 id，
  // 于是"重复预览"是幂等的（覆盖同一个文件），而不是在磁盘上堆一串等价产物。
  const artifactId = `CA-${snapshotHash.slice(0, 16)}-${payloadHash.slice(0, 16)}`
  return deepFreeze({
    artifactId,
    version: ARTIFACT_VERSION,
    createdAt,
    expiresAt,
    projectId: String(input.projectId ?? ''),
    recordId: String(input.recordId ?? ''),
    draftId: String(input.draftId ?? ''),
    snapshotHash,
    payloadHash,
    snapshot: input.snapshot,
    payload: input.payload,
    compiled: input.compiled ?? {},
  })
}

/**
 * 判断一份产物现在能不能用。
 *
 * 四道检查，每一条都对应一种"作者批准的和要发出去的不是同一件事"：
 *
 * 1. **结构** —— 不是本模块写的产物一律拒绝，不做"尽力解释"。
 * 2. **作品** —— A 作品的产物不能拿来写 B 作品。
 * 3. **有效期** —— 冻结的是字节，不是意图；太久之后作品本身可能已经变了。
 * 4. **输入摘要** —— 配置被改过就必须重新预览。
 *
 * `payloadHash` 由调用方在**读回之后**用 {@link payloadHashOf} 复算，不在这里做：产物文件
 * 可能被手工改过，而"文件内容与它自称的摘要一致"是读回方唯一能验证的事。
 *
 * @param {object} artifact - 候选产物。
 * @param {object} expected - 期望条件。
 * @param {string} expected.projectId - 当前作品 id。
 * @param {string} expected.snapshotHash - 用**当前输入**重算出的摘要。
 * @param {string} [expected.now] - 当前时刻（ISO）；缺省取当前时刻。
 * @returns {{ok: true}|{ok: false, code: string, reason: string}} 判定。
 */
export function assertArtifactUsable(artifact, expected) {
  if (artifact === null || typeof artifact !== 'object' || Array.isArray(artifact)) {
    return { ok: false, code: ARTIFACT_CODES.INVALID, reason: '编译产物必须是对象' }
  }
  if (artifact.version !== ARTIFACT_VERSION) {
    return {
      ok: false,
      code: ARTIFACT_CODES.INVALID,
      reason: `编译产物版本 ${String(artifact.version)} 不是本模块支持的 ${ARTIFACT_VERSION}`,
    }
  }
  for (const field of ['artifactId', 'snapshotHash', 'payloadHash']) {
    if (typeof artifact[field] !== 'string' || artifact[field] === '') {
      return { ok: false, code: ARTIFACT_CODES.INVALID, reason: `编译产物缺少 ${field}` }
    }
  }
  if (artifact.payload === null || typeof artifact.payload !== 'object' || Array.isArray(artifact.payload)) {
    return { ok: false, code: ARTIFACT_CODES.INVALID, reason: '编译产物缺少请求体' }
  }
  const projectId = String(expected?.projectId ?? '')
  if (String(artifact.projectId ?? '') !== projectId) {
    return {
      ok: false,
      code: ARTIFACT_CODES.PROJECT_MISMATCH,
      reason: `编译产物属于另一个作品（产物 ${String(artifact.projectId)}，当前 ${projectId}）`,
    }
  }
  const now = typeof expected?.now === 'string' && expected.now !== '' ? expected.now : new Date().toISOString()
  const expiresAt = Date.parse(String(artifact.expiresAt ?? ''))
  if (!Number.isFinite(expiresAt)) {
    return { ok: false, code: ARTIFACT_CODES.INVALID, reason: '编译产物的 expiresAt 无法解析' }
  }
  if (Date.parse(now) >= expiresAt) {
    return {
      ok: false,
      code: ARTIFACT_CODES.EXPIRED,
      reason: `编译产物已于 ${artifact.expiresAt} 过期（冻结的是字节，不是当时的意图）：请重新预览`,
    }
  }
  const expectedSnapshot = String(expected?.snapshotHash ?? '')
  if (expectedSnapshot !== '' && expectedSnapshot !== artifact.snapshotHash) {
    return {
      ok: false,
      code: ARTIFACT_CODES.SNAPSHOT_MISMATCH,
      reason: '预览之后输入被改动过（设计、请求、预设或世界书）：请重新预览再发送',
    }
  }
  return { ok: true }
}

/**
 * 校验产物文件内容与它自称的 `payloadHash` 一致。
 *
 * @param {object} artifact - 读回的产物。
 * @returns {{ok: true}|{ok: false, code: string, reason: string}} 判定。
 */
export function assertPayloadIntegrity(artifact) {
  const actual = payloadHashOf(artifact.payload)
  if (actual !== artifact.payloadHash) {
    return {
      ok: false,
      code: ARTIFACT_CODES.PAYLOAD_MISMATCH,
      reason: `编译产物文件被改动过：请求体摘要 ${actual.slice(0, 12)} 与产物记录的 ${String(artifact.payloadHash).slice(0, 12)} 不一致`,
    }
  }
  return { ok: true }
}

/**
 * 产物 id 的合法形状。
 *
 * 产物 id 会被拼进文件路径，因此必须在**入口**就拒绝一切可能逃出目录的写法，而不是依赖
 * 调用方"不会传坏值"。这里只接受本模块自己生成的形状（`CA-<16 hex>-<16 hex>`）。
 */
const ARTIFACT_ID_PATTERN = /^CA-[0-9a-f]{16}-[0-9a-f]{16}$/u

/**
 * Host 侧的编译产物存储。
 *
 * 落在 `<作品根>/.novel-runtime/compilations/<artifactId>.json`：**按作品隔离**，因为产物
 * 里的请求体引用了这个作品的上下文，把它放到共享目录只会制造"另一个作品读到它"的机会。
 *
 * 写入用包内既有的 `atomicWriteJson`（同目录临时文件 + 原子替换），因此一次被杀掉的写入
 * 不会留下半份产物——半份产物比没有产物更坏：它会让"读回成功"和"内容正确"变成两件事。
 */
export class CompilationArtifactStore {
  /**
   * @param {string} projectRoot - 作品根目录。
   */
  constructor(projectRoot) {
    this.project_root = String(projectRoot)
    this.root = join(this.project_root, ...ARTIFACT_DIRECTORY.split('/'))
  }

  /**
   * 一个产物 id 对应的文件路径。
   * @param {string} artifactId - 产物 id。
   * @returns {string} 绝对路径。
   * @throws {Error} `COMPILATION_ARTIFACT_MISSING`：id 形状非法。
   */
  pathOf(artifactId) {
    const id = String(artifactId ?? '')
    if (!ARTIFACT_ID_PATTERN.test(id)) {
      const error = new Error(`${ARTIFACT_CODES.MISSING}: 非法的编译产物 id ${JSON.stringify(id)}`)
      error.name = 'CompilationArtifactError'
      throw error
    }
    return join(this.root, `${id}.json`)
  }

  /**
   * 保存一份产物。**同 id 覆盖**：产物 id 由内容派生，同内容重复保存是幂等的。
   * @param {object} artifact - {@link buildArtifact} 的产物。
   * @returns {string} 落盘路径。
   */
  save(artifact) {
    const target = this.pathOf(artifact.artifactId)
    atomicWriteText(target, JSON.stringify(storeJsonTexts(this.project_root,JSON.parse(JSON.stringify(artifact))),null,2))
    return target
  }

  /**
   * 读回一份产物。
   *
   * 每一个失败都是**返回**而不是抛出（除了非法的 id 形状，那是调用方的编程错误）：
   * 这些调用坐在 Remote 后面，异常会变成界面上的未捕获错误，而不是一句作者能读的说明。
   *
   * @param {string} artifactId - 产物 id。
   * @returns {{ok: true, artifact: object, path: string}|{ok: false, code: string, reason: string}} 读回结果。
   */
  load(artifactId) {
    let target
    try {
      target = this.pathOf(artifactId)
    } catch (error) {
      return { ok: false, code: ARTIFACT_CODES.MISSING, reason: String(error?.message ?? error) }
    }
    if (!existsSync(target)) {
      return {
        ok: false,
        code: ARTIFACT_CODES.MISSING,
        reason: `编译产物不存在或已被清理：${String(artifactId)}；请重新预览`,
      }
    }
    let parsed
    try {
      parsed = restoreJsonTexts(this.project_root,JSON.parse(readFileSync(target, 'utf8').replace(/^\uFEFF/, '')))
    } catch (error) {
      return {
        ok: false,
        code: ARTIFACT_CODES.CORRUPT,
        reason: `编译产物无法解析：${String(error?.message ?? error)}`,
      }
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, code: ARTIFACT_CODES.CORRUPT, reason: '编译产物的顶层不是对象' }
    }
    const integrity = assertPayloadIntegrity(parsed)
    if (integrity.ok !== true) return integrity
    return { ok: true, artifact: deepFreeze(parsed), path: target }
  }

  /** Read one frozen prompt block without loading unrelated long strings. */
  inspect(artifactId,blockId) {
    try {
      const stored=JSON.parse(readFileSync(this.pathOf(artifactId),'utf8').replace(/^\uFEFF/,''))
      const metadata=restoreJsonTexts(this.project_root,stored,{includeText:()=>false})
      const context=metadata.compiled?.finalPromptDiagnostics?.compiledContext
      const blocks=Array.isArray(context)?context:context?.blocks??[]
      let index=blockId?blocks.findIndex(block=>block.id===blockId):-1
      const text=blockId==='text-prompt'
      if(text&&!Object.hasOwn(metadata.payload??{},'prompt'))return {ok:false,code:ARTIFACT_CODES.INVALID,reason:'这份产物使用消息协议，没有文本请求区块'}
      const message=typeof blockId==='string'&&/^message-\d+$/.test(blockId)?Number(blockId.slice(8)):null
      if(blockId&&!text&&index<0&&!(Number.isInteger(message)&&metadata.payload?.messages?.[message]))return {ok:false,code:ARTIFACT_CODES.INVALID,reason:'所选冻结区块不存在'}
      const artifact=restoreJsonTexts(this.project_root,stored,{includeText:path=>text?path[0]==='payload'&&path[1]==='prompt':message!==null?path[0]==='payload'&&path[1]==='messages'&&path[2]===message:
        path[0]==='compiled'&&path[1]==='finalPromptDiagnostics'&&path[2]==='compiledContext'&&(!blockId||path[3]===index||path[3]==='blocks'&&path[4]===index)})
      const full=artifact.compiled?.finalPromptDiagnostics?.compiledContext
      const selected=text?[{id:'text-prompt',label:'完整文本请求',role:'user',content:artifact.payload.prompt}]:message!==null?[{id:blockId,role:artifact.payload.messages[message].role,content:artifact.payload.messages[message].content}]:
        (Array.isArray(full)?full:full?.blocks??[]).filter(block=>!blockId||block.id===blockId)
      return {ok:true,compilationId:`runtime-preview:${artifactId}`,compiledContext:{blocks:selected},promptAudit:artifact.compiled?.finalPromptDiagnostics?.promptAudit??null}
    }catch(error){return {ok:false,code:ARTIFACT_CODES.CORRUPT,reason:String(error.message??error)}}
  }

  /**
   * 列出目录里现有的产物 id（按文件名，不含后缀）。
   * @returns {string[]} 产物 id 列表。
   */
  list() {
    if (!existsSync(this.root)) return []
    return readdirSync(this.root)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .filter((id) => ARTIFACT_ID_PATTERN.test(id))
      .sort()
  }

  /**
   * 清理过期产物。
   *
   * 产物是**一次性授权**：用过之后就不再需要，过期之后留着只会让人以为还能用。返回清理
   * 数量而不是静默删除，是为了让调用方能在自检里断言"确实清了"。
   *
   * @param {object} [options] - 选项。
   * @param {string} [options.now] - 当前时刻（ISO）。
   * @param {number} [options.keepSeconds] - 过期之后再多留一会儿（秒），用于排查。
   * @returns {{removed: number, failed: number}} 清理结果。
   */
  prune(options = {}) {
    const now = Date.parse(typeof options.now === 'string' && options.now !== '' ? options.now : new Date().toISOString())
    const keep = Number.isFinite(options.keepSeconds) ? Number(options.keepSeconds) : 0
    let removed = 0
    let failed = 0
    for (const id of this.list()) {
      const target = join(this.root, `${id}.json`)
      let expiresAt = Number.NaN
      try {
        expiresAt = Date.parse(String(JSON.parse(readFileSync(target, 'utf8')).expiresAt ?? ''))
      } catch {
        // 读不出来的产物按"过期"处理：它已经不可能被用，留着只会占位。
        expiresAt = Number.NaN
      }
      const dead = !Number.isFinite(expiresAt) || now >= expiresAt + keep * 1000
      if (!dead) continue
      try {
        rmSync(target)
        removed += 1
      } catch {
        failed += 1
      }
    }
    return { removed, failed }
  }

  /**
   * 目录里最早与最晚的产物时刻，供自检报告用。
   * @returns {{count: number, bytes: number}} 数量与占用字节数。
   */
  stats() {
    const ids = this.list()
    let bytes = 0
    for (const id of ids) {
      try {
        bytes += statSync(join(this.root, `${id}.json`)).size
      } catch {
        // 统计不是断言：读不到就不计。
      }
    }
    return { count: ids.length, bytes }
  }
}
