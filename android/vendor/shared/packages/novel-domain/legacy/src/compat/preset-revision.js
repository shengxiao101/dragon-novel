/**
 * 酒馆预设的**版本仓库**：原件保存 + 规范化副本 + 不可变修订。
 *
 * 设计依据
 * --------
 * - `novel-workshop插件完整设计与实施方案.md` 第 8.2 节：**旧任务引用不可变修订**。
 *   所以本模块**没有覆盖写入口**：{@link saveRevision} 永不覆盖已存在的修订号，
 *   修订号被占用时一律分配下一个空号；{@link deleteRevision} 是唯一的删除入口，
 *   而且删的是**整个预设 id**，不是单个修订。
 * - 第 6.3 节「预设库」：稳定 ID 与原文件名称分离；同名导入不覆盖；支持导入、
 *   复制、保存、导出、删除、版本。
 *
 * 稳定 ID 是怎么来的（**不猜**，逐条给理由）
 * ------------------------------------------
 * `id` = `p-` + `sha256('<命名空间>\0<projectId>\0<规范化文件名>')` 的前 16 位十六进制。
 *
 * 为什么文件名（而不是内容）参与 id：第 6.3 节的两条要求必须同时成立——
 * 「同名导入不覆盖」要求**同名文件落到同一个预设 id 下**（否则同名导入会变成两个
 * 互不相干的预设，那不叫「不覆盖」，叫「另建一个」）；「版本」要求同一 id 下能有多个
 * 修订。若 id 取内容哈希，同名但内容不同的文件会得到不同 id，永远产生不出
 * 「同名文件的新修订」，与第 6.3 节直接冲突。文件名因此参与 id，但**只以规范化形式
 * 参与**（`trim` + NFC + 小写，见 {@link presetId}），并且只出现在 id 里：给人看的名字
 * 始终是记录里的 `sourceName`，改展示名不会改 id（这就是「稳定 ID 与原文件名称分离」）。
 *
 * `projectId` 也参与 id：预设库挂在作品根下，不同作品的同名文件是两条记录。
 *
 * 落盘布局
 * --------
 * ```text
 * <root>/.novel-workshop/presets/<id>/meta.json     # 索引（派生数据，可重建）
 * <root>/.novel-workshop/presets/<id>/r001.json     # 修订记录：规范化副本 + 元数据
 * <root>/.novel-workshop/presets/<id>/r001.raw.txt  # 原件：逐字节可导出的原始文本
 * ```
 *
 * 两类文件都经 {@link module:lib/fsx.atomicWriteJson} / `atomicWriteText` 原子写，
 * 中断只会留下「旧文件」或「完整新文件」，不会留下半写文件被下游当合法输入。
 * `meta.json` 是**派生**的：{@link listRevisions} 直接扫目录，不依赖它，所以
 * meta 写坏也不影响读取，{@link rebuildPresetMeta} 可以重建。
 *
 * 规范化时保留未知字段
 * --------------------
 * 酒馆预设里带插件扩展字段（例如挂在提示词条目上的扩展配置）。规范化**不丢键**：
 * 已知字段按字段目录识别，未知字段原样保留，并把它们的**最外层路径**记进
 * `unknownFields`（模板形式，数组下标写成 `[]`，例如 `data.prompts[].extensions`）。
 * 已知路径来自 `assets/compat/preset-prompts.json` 的提示词字段、`openai.js:298-401`
 * 的 `settingsToUpdate` 键表，以及 instruct / sysprompt / textgen 三张源码键表，逐条
 * 可回源复核；目录不可读时本模块降级并在 `warnings` 里报
 * `FIELD_CATALOG_UNAVAILABLE`，不静默假装全认识。
 *
 * 兼容等级
 * --------
 * 本模块达到 **C1（编辑兼容）**：预设可保存、重载与导出，未知字段不丢。它不做
 * 消息组装（C2）也不执行参数透传（C3）。
 *
 * @module compat/preset-revision
 */

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

import { sha256Text } from '../lib/hashing.js'
import { atomicWriteJson, atomicWriteText, readBytesIfExists, readTextIfExists } from '../lib/fsx.js'
import { NovelError, PATH_ESCAPE } from '../lib/errors.js'
import { isSafeRelativePath } from '../lib/paths.js'
import { fieldsOf } from './field-catalog.js'
import { ALL_SOURCE_FORMATS, SOURCE_FORMAT, classifyPreset } from './preset-formats.js'

// --------------------------------------------------------------------------
// 常量
// --------------------------------------------------------------------------

/** 仓库根相对于作品根的路径。 */
export const PRESET_DIR_RELATIVE = '.novel-workshop/presets'

/** 稳定 id 的哈希命名空间；改它等于让全部既有 id 失效，只能随大版本改。 */
export const PRESET_ID_NAMESPACE = 'novel-workshop/preset/v1'

/** 修订号在文件名里的最少位数（`r001`）。超过三位按实际位数展开（`r1000`）。 */
export const REVISION_DIGITS = 3

/** 索引文件名。 */
export const META_FILE_NAME = 'meta.json'

/**
 * 本模块抛出的稳定诊断码。
 *
 * 全部通过 `error.code` 暴露，`error.message` 形如 `` `${code}: 中文说明` ``。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const PRESET_ERROR_CODES = Object.freeze({
  /** `sourceName` 缺失、不是字符串或去空白后为空。 */
  SOURCE_NAME_REQUIRED: 'SOURCE_NAME_REQUIRED',
  /** `rawText` 不是字符串。 */
  RAW_TEXT_NOT_STRING: 'RAW_TEXT_NOT_STRING',
  /** `rawText` 不是合法 JSON（去 BOM 后仍解析失败）。 */
  RAW_TEXT_NOT_JSON: 'RAW_TEXT_NOT_JSON',
  /** `rawFormat` 既不是缺省值，也不是字符串。 */
  RAW_FORMAT_NOT_STRING: 'RAW_FORMAT_NOT_STRING',
  /** `saveRevision` 收到的对象不像一个修订记录。 */
  REVISION_INVALID: 'REVISION_INVALID',
  /** 该 id 下没有任何修订。 */
  PRESET_NOT_FOUND: 'PRESET_NOT_FOUND',
  /** 该 id 存在，但没有指定的修订号。 */
  REVISION_NOT_FOUND: 'REVISION_NOT_FOUND',
  /** 修订文件存在但读不出、或不是合法 JSON。 */
  REVISION_UNREADABLE: 'REVISION_UNREADABLE',
  /** 原子写失败（由 `lib/fsx` 抛出，此处登记以便上层统一处理）。 */
  WRITE_FAILED: 'WRITE_FAILED',
})

/**
 * `warnings` 里会用到的稳定告警码。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const PRESET_WARNING_CODES = Object.freeze({
  /** `rawFormat` 是字符串但不在 `preset-formats.js` 的取值清单里。 */
  SOURCE_FORMAT_UNRECOGNIZED: 'SOURCE_FORMAT_UNRECOGNIZED',
  /** 未给 `rawFormat`，已用 `classifyPreset` 自动判定。 */
  SOURCE_FORMAT_AUTO: 'SOURCE_FORMAT_AUTO',
  /** 字段目录不可读，已知字段判定降级。 */
  FIELD_CATALOG_UNAVAILABLE: 'FIELD_CATALOG_UNAVAILABLE',
  /** 来源格式未识别，未做未知字段判定（全部键原样保留）。 */
  UNKNOWN_FIELDS_NOT_CHECKED: 'UNKNOWN_FIELDS_NOT_CHECKED',
})

/**
 * 已知键的补充来源（字段目录之外的键），逐条给出 `文件:行号`。
 *
 * 字段目录（`preset-prompts.json` / `preset-sampling.json`）覆盖提示词与采样字段，
 * 但**不覆盖**这几类：`name`（预设管理器的展示名）、instruct 模板的模板字段、
 * system prompt 模板字段、文本补全设置字段。它们直接从冻结源码抄来，不猜。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const EXTRA_KEY_SOURCES = Object.freeze({
  /** 预设导入时把文件名写回 `data.name`（`data.name ?? fileName`）。 */
  PRESET_NAME: 'public/scripts/preset-manager.js:1114-1119',
  /** instruct / context / sysprompt / reasoning 的预设体带 `name`。 */
  TEMPLATE_NAME: 'public/scripts/preset-manager.js:127-185',
  /** instruct 模板的属性全集（`controls[].property`）。 */
  INSTRUCT_PROPERTIES: 'public/scripts/instruct-mode.js:23-48',
  /** system prompt 模板结构：`name` + `content`，可选 `post_history`。 */
  SYSPROMPT_STRUCT: 'public/scripts/sysprompt.js:15,86；:64-65',
  /** 文本补全设置对象 `textgenerationwebui_settings` 的键全集。 */
  TEXTGEN_SETTINGS: 'public/scripts/textgen-settings.js:144-237',
})

/**
 * OpenAI（Chat Completion）**预设文件**根上的键全集，逐字取自
 * `public/scripts/openai.js:298-401` 的 `settingsToUpdate` 的**键**（102 个）。
 *
 * **必须用这张表，不能用 `preset-sampling.json` 的 `path`**：预设文件由
 * `getChatCompletionPreset()` 生成，它按
 * `presetBody[presetKey] = settings[settingsKey]`（`openai.js:4479-4481`）写入，
 * 即键取 `settingsToUpdate` 的**键**（`temperature`、`frequency_penalty`…），
 * 而字段目录登记的是**设置对象**的键（`data.temp_openai`、`data.freq_pen_openai`…，
 * 见 `openai.js:300-303` 的第二个数组元素）。两者是同一批设置的两个不同名字，
 * 混用会让每一个采样键都被误判成「未知字段」。`prompts` 与 `prompt_order`
 * 同时出现在这张表里（`openai.js:369-370`），与目录里的提示词字段拼在一起即为全集。
 *
 * @type {Readonly<string[]>}
 */
export const OPENAI_PRESET_KEYS = Object.freeze([
  'chat_completion_source',
  'temperature', 'frequency_penalty', 'presence_penalty', 'top_p', 'top_k', 'top_a', 'min_p',
  'repetition_penalty', 'max_context_unlocked', 'group_models', 'sort_models',
  'openai_model', 'claude_model', 'openrouter_model',
  'openrouter_use_fallback', 'openrouter_providers', 'openrouter_quantizations',
  'openrouter_allow_fallbacks', 'openrouter_middleout', 'tool_reasoning_mode',
  'ai21_model', 'mistralai_model', 'cohere_model', 'perplexity_model', 'groq_model',
  'chutes_model', 'siliconflow_model', 'siliconflow_endpoint', 'minimax_model', 'minimax_endpoint',
  'electronhub_model', 'nanogpt_model', 'nanogpt_provider', 'nanogpt_payg_override',
  'deepseek_model', 'aimlapi_model', 'xai_model', 'pollinations_model', 'moonshot_model',
  'fireworks_model', 'cometapi_model', 'custom_model', 'custom_url',
  'custom_include_body', 'custom_exclude_body', 'custom_include_headers',
  'custom_prompt_post_processing',
  'google_model', 'vertexai_model', 'zai_model', 'zai_endpoint',
  'workers_ai_model', 'workers_ai_account_id',
  'openai_max_context', 'openai_max_tokens', 'names_behavior', 'send_if_empty',
  'impersonation_prompt', 'new_chat_prompt', 'new_group_chat_prompt', 'new_example_chat_prompt',
  'continue_nudge_prompt', 'bias_preset_selected', 'reverse_proxy',
  'wi_format', 'scenario_format', 'personality_format', 'group_nudge_prompt',
  'stream_openai', 'prompts', 'prompt_order', 'show_external_models', 'proxy_password',
  'assistant_prefill', 'assistant_impersonation', 'use_sysprompt',
  'vertexai_auth_mode', 'vertexai_region', 'vertexai_express_project_id',
  'squash_system_messages', 'media_inlining', 'inline_image_quality',
  'continue_prefill', 'continue_postfix', 'function_calling', 'tool_call_recurse_limit',
  'show_thoughts', 'reasoning_effort', 'verbosity', 'enable_web_search', 'seed', 'n',
  'bypass_status_check', 'request_images', 'request_image_aspect_ratio', 'request_image_resolution',
  'azure_base_url', 'azure_deployment_name', 'azure_api_version', 'azure_openai_model',
  'extensions',
])

/**
 * instruct 模板的键，逐字取自 `public/scripts/instruct-mode.js:23-48` 的
 * `controls[].property`（24 项），外加 `name`。
 *
 * @type {Readonly<string[]>}
 */
export const INSTRUCT_TEMPLATE_KEYS = Object.freeze([
  'name',
  'enabled',
  'wrap',
  'macro',
  'story_string_prefix',
  'story_string_suffix',
  'input_sequence',
  'input_suffix',
  'output_sequence',
  'output_suffix',
  'system_sequence',
  'system_suffix',
  'last_system_sequence',
  'user_alignment_message',
  'stop_sequence',
  'first_output_sequence',
  'last_output_sequence',
  'first_input_sequence',
  'last_input_sequence',
  'activation_regex',
  'bind_to_context',
  'skip_examples',
  'names_behavior',
  'system_same_as_user',
  'sequences_as_stop_strings',
])

/**
 * system prompt 模板的键，取自 `public/scripts/sysprompt.js:15,86`（`name` + `content`）
 * 与 `:64-65`（`power_user.sysprompt.content` / `post_history`）。
 *
 * @type {Readonly<string[]>}
 */
export const SYSTEM_PROMPT_TEMPLATE_KEYS = Object.freeze(['name', 'content', 'post_history'])
export const CONTEXT_TEMPLATE_KEYS = Object.freeze([
  'name', 'story_string', 'example_separator', 'chat_start', 'use_stop_strings',
  'names_as_stop_strings', 'story_string_position', 'story_string_depth',
  'story_string_role', 'always_force_name2', 'trim_sentences', 'single_line',
])

/**
 * 文本补全设置的键全集，逐字取自 `public/scripts/textgen-settings.js:144-237`
 * 的 `textgenerationwebui_settings` 对象字面量（对象在 237 行闭合），外加 `name`。
 *
 * 低置信度提示：目录 `preset-sampling.json` 只登记了其中两个键
 * （`typical_p` / `tfs`，标 `confidence: low`），其余键在此处按源码逐字抄录。
 *
 * @type {Readonly<string[]>}
 */
export const TEXTGEN_PRESET_KEYS = Object.freeze([
  'name',
  'temp', 'temperature_last', 'top_p', 'top_k', 'top_a', 'tfs',
  'epsilon_cutoff', 'eta_cutoff', 'typical_p', 'min_p',
  'rep_pen', 'rep_pen_range', 'rep_pen_decay', 'rep_pen_slope',
  'no_repeat_ngram_size', 'penalty_alpha', 'num_beams', 'length_penalty', 'min_length',
  'encoder_rep_pen', 'freq_pen', 'presence_pen', 'skew', 'do_sample', 'early_stopping',
  'dynatemp', 'min_temp', 'max_temp', 'dynatemp_exponent',
  'smoothing_factor', 'smoothing_curve',
  'dry_allowed_length', 'dry_multiplier', 'dry_base', 'dry_sequence_breakers', 'dry_penalty_last_n',
  'max_tokens_second', 'seed', 'preset', 'add_bos_token', 'stopping_strings', 'ban_eos_token',
  'skip_special_tokens', 'include_reasoning', 'streaming',
  'mirostat_mode', 'mirostat_tau', 'mirostat_eta', 'guidance_scale',
  'negative_prompt', 'grammar_string', 'json_schema', 'json_schema_allow_empty',
  'banned_tokens', 'global_banned_tokens', 'send_banned_tokens',
  'sampler_priority', 'samplers', 'samplers_priorities',
  'ignore_eos_token', 'spaces_between_special_tokens', 'speculative_ngram',
  'type', 'mancer_model', 'togetherai_model', 'infermaticai_model', 'ollama_model',
  'openrouter_model', 'openrouter_providers', 'openrouter_quantizations',
  'vllm_model', 'aphrodite_model', 'dreamgen_model', 'tabby_model', 'llamacpp_model',
  'sampler_order', 'logit_bias', 'n', 'server_urls', 'custom_model',
  'bypass_status_check', 'openrouter_allow_fallbacks',
  'xtc_threshold', 'xtc_probability', 'nsigma', 'min_keep',
  'featherless_model', 'generic_model', 'extensions',
  'adaptive_target', 'adaptive_decay',
])

// --------------------------------------------------------------------------
// 内部工具
// --------------------------------------------------------------------------

/**
 * 构造一个带稳定码的错误。
 *
 * @param {string} code - 见 {@link PRESET_ERROR_CODES}。
 * @param {string} reason - 中文说明。
 * @returns {Error} 带 `code` 的错误对象。
 */
function presetError(code, reason) {
  const error = new Error(`${code}: ${reason}`)
  error.code = code
  return error
}

/**
 * 判断是否为普通对象（排除 `null` 与数组）。
 *
 * @param {unknown} value - 任意值。
 * @returns {boolean} 是普通对象返回 `true`。
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 去掉字符串开头的 BOM。
 *
 * `JSON.parse` 遇到 BOM 会抛错，而酒馆导出的文件可能带 BOM；`lib/fsx` 的
 * `readTextIfExists` 与 `lib/json` 都按「剥 BOM」处理，这里保持一致。
 * **注意**：剥 BOM 只用于解析；`rawHash` 与原件导出用的仍是未剥的原始文本。
 *
 * @param {string} text - 原始文本。
 * @returns {string} 去掉开头 BOM 的文本。
 */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * 读一个 JSON 文件；不存在返回 `undefined`，存在但读不动则抛稳定码。
 *
 * @param {string} target - 文件路径。
 * @returns {unknown|undefined} 解析结果，或 `undefined`。
 * @throws {Error} `code: 'REVISION_UNREADABLE'`。
 */
function readJsonStrict(target) {
  const text = readTextIfExists(target)
  if (text === undefined) return undefined
  try {
    return JSON.parse(stripBom(text))
  } catch (error) {
    throw presetError(PRESET_ERROR_CODES.REVISION_UNREADABLE, `修订文件不是合法 JSON：${target}（${error.message}）`)
  }
}

/**
 * 修订号 → 文件名里的数字段。
 *
 * @param {number} revision - 修订号，正整数。
 * @returns {string} 例如 `001`。
 */
function revisionToken(revision) {
  return String(revision).padStart(REVISION_DIGITS, '0')
}

/**
 * 修订文件名（规范化副本）。
 *
 * @param {number} revision - 修订号。
 * @returns {string} 例如 `r001.json`。
 */
function revisionFileName(revision) {
  return `r${revisionToken(revision)}.json`
}

/**
 * 原件文件名。
 *
 * @param {number} revision - 修订号。
 * @returns {string} 例如 `r001.raw.txt`。
 */
function rawFileName(revision) {
  return `r${revisionToken(revision)}.raw.txt`
}

/**
 * 从文件名解析修订号。
 *
 * @param {string} fileName - 目录项名。
 * @returns {number|null} 修订号，不匹配返回 `null`。
 */
function revisionFromFileName(fileName) {
  const match = /^r(\d+)\.json$/.exec(fileName)
  return match === null ? null : Number.parseInt(match[1], 10)
}

// --------------------------------------------------------------------------
// 路径
// --------------------------------------------------------------------------

/**
 * 仓库根目录：`<root>/.novel-workshop/presets`。
 *
 * @param {string} root - 作品根目录。
 * @returns {string} 仓库根目录的绝对或相对路径（按 `root` 原样拼接）。
 */
export function presetsDir(root) {
  return join(root, ...PRESET_DIR_RELATIVE.split('/'))
}

/**
 * 一个预设 id 是否可以安全地当作**单个目录名**拼进路径。
 *
 * id 是外部入参：`loadRevision` / `exportRaw` / `exportNormalized` /
 * `verifyRevision` / `deleteRevision` / `listRevisions` 都收调用方给的 id，而
 * `index.js` 的 `loadRevision` / `exportPreset` 命令把它从客户端载荷里原样透传。
 * 本模块自己拼路径（`join(presetsDir(root), id)`），**没有**经过
 * `lib/paths.js` 的 `resolveAndValidateProjectPath`，所以这里必须自己拦：
 *
 * - `../../…` —— `join` 会把上跳分量折叠掉，目标落到预设仓库之外（实测可读到
 *   仓库外的 `r001.raw.txt`，`deleteRevision` 更会 `rm -rf` 掉那个目录）；
 * - `a/b`、`a\\b` —— id 本该是一个目录名，多分量意味着写到仓库下的另一处；
 * - 盘符 / UNC / `\\?\` 绝对路径 —— 交给 `isSafeRelativePath` 判；
 * - `x:y`（NTFS ADS）、`CON`/`NUL`（设备名）、尾点与尾空格（Win32 静默丢弃）——
 *   同样交给 `isSafeRelativePath`，它已经在 `lib/paths.js` 里逐条收紧过。
 *
 * 判据直接复用 `lib/paths.js` 的 `isSafeRelativePath`，不在这里另写一份：
 * 该模块的注释记着"每个模块一份排除清单"已经漂移过一次。
 *
 * @param {unknown} id - 调用方给的预设 id。
 * @returns {boolean} 可安全拼接返回 `true`。
 */
export function isSafePresetId(id) {
  if (typeof id !== 'string' || id === '') return false
  if (id.includes('/') || id.includes('\\')) return false
  return isSafeRelativePath(id)
}

/**
 * 单个预设 id 的目录：`<root>/.novel-workshop/presets/<id>`。
 *
 * 所有本模块的路径拼接都经过这里，于是 id 的形状检查只有一处（见
 * {@link isSafePresetId}）。
 *
 * @param {string} root - 作品根目录。
 * @param {string} id - 稳定预设 id（见 {@link presetId}）。
 * @returns {string} 预设目录。
 * @throws {NovelError} `code: 'PATH_ESCAPE'`：id 不能当作单个目录名使用。
 */
export function presetDir(root, id) {
  if (!isSafePresetId(id)) {
    // 用 `lib/paths.js` 共用的 `PATH_ESCAPE`，而不是本模块自己的码表：这是同一类
    // 越界（结构上不是根内的规范化相对路径），上游按 `PATH_ESCAPE` 分流的门禁
    // 也能认出来。`PRESET_ERROR_CODES` 是逐条冻结、有测试钉住的表，不该为一个
    // 复用既有语义的情况扩容。
    throw new NovelError(
      PATH_ESCAPE,
      `预设 id 必须是单个安全的目录名（不得含 / \\ .. 盘符 冒号 尾点或设备名）：${JSON.stringify(id)}`,
      { preset_id: id },
    )
  }
  return join(presetsDir(root), id)
}

// --------------------------------------------------------------------------
// 稳定 ID
// --------------------------------------------------------------------------

/**
 * 文件名的 id 规范化：去首尾空白 + Unicode NFC + 小写。
 *
 * 小写化的理由：Windows 文件系统大小写不敏感，`Preset.json` 与 `preset.json`
 * 在同一个作品里实际是同一个文件，若按大小写敏感取 id 会出现两个只差大小写的
 * 预设目录，违反「同名导入不覆盖」。代价是 Linux 上两个只差大小写的文件会被
 * 合并——这是**有意的取舍**，已在报告「已知行为差异」里登记。
 *
 * @param {string} sourceName - 原始文件名。
 * @returns {string} 规范化后的名字。
 */
function normalizeName(sourceName) {
  return sourceName.trim().normalize('NFC').toLowerCase()
}

/**
 * 由文件名与作品 id 计算**稳定预设 id**。
 *
 * 幂等且与内容无关：同一 `(sourceName, projectId)` 永远得到同一个 id，
 * 因此同名文件重复导入不会新建预设，只会新增修订（第 6.3 节）。
 *
 * @param {string} sourceName - 原始文件名（如 `My Preset.json`）。
 * @param {string} [projectId] - 作品 id；缺省按空串参与哈希。
 * @returns {string} `p-` + 16 位十六进制。
 */
export function presetId(sourceName, projectId) {
  const material = [PRESET_ID_NAMESPACE, projectId ?? '', normalizeName(sourceName)].join('\u0000')
  return `p-${sha256Text(material).slice(0, 16)}`
}

// --------------------------------------------------------------------------
// 规范化
// --------------------------------------------------------------------------

/**
 * 一种来源格式的已知键路径模板集合（模板里的数组下标写成 `[]`）。
 *
 * 来源与依据：
 * - 提示词字段来自目录 `assets/compat/preset-prompts.json` 的 `path`；
 * - OpenAI 预设的其余键来自 {@link OPENAI_PRESET_KEYS}（`openai.js:298-401`）；
 * - bundle 的包装层三键 `version` / `type` / `data`（`PromptManager.js:1793-1798`）；
 * - `name`（`preset-manager.js:1114-1119`）；
 * - instruct / sysprompt / textgen 三张键表（见 {@link EXTRA_KEY_SOURCES}）。
 *
 * **为什么不读 `preset-sampling.json`**：那个目录的 `path` 记的是**设置对象**的键
 * （`data.temp_openai`），而预设文件里是 `settingsToUpdate` 的**键**（`temperature`）。
 * 拿目录当预设文件的已知键表，会把每一个采样键都误报成未知字段。两者的对应关系
 * 见 `openai.js:300-303`（`['#temp_openai', 'temp_openai', …]` 对应键 `temperature`）。
 *
 * 提示词字段带 `data.` 前缀（`data.prompts[].identifier`）：bundle 的字段就在 `data`
 * 下面，所以**原样使用**；扁平体（OpenAI 预设、根级提示词表）把这些键直接放在根上，
 * 所以**剥掉 `data.` 前缀**。
 *
 * @param {string} sourceFormat - 见 `preset-formats.js` 的 `SOURCE_FORMAT`。
 * @returns {{paths: Set<string>, checked: boolean, degraded: boolean}} 已知路径、是否做了判定、是否降级。
 */
function knownPathsFor(sourceFormat) {
  const paths = new Set()
  let checked = true
  let degraded = false

  if (sourceFormat === SOURCE_FORMAT.UNKNOWN) {
    // 格式都没认出来，谈「哪些键是插件扩展字段」没有依据，直接不判。
    return { paths, checked: false, degraded }
  }

  const isBundle = sourceFormat === SOURCE_FORMAT.PROMPT_MANAGER_BUNDLE
  if (isBundle) {
    // PromptManager.export() 的包装层：public/scripts/PromptManager.js:1793-1798。
    for (const key of ['version', 'type', 'data']) paths.add(key)
  }
  // 预设管理器导入时写回的展示名：preset-manager.js:1114-1119。
  paths.add('name')

  const strip = (path) => (isBundle ? path : path.startsWith('data.') ? path.slice('data.'.length) : path)

  try {
    for (const field of fieldsOf('prompts')) paths.add(strip(field.path))
  } catch {
    degraded = true
  }

  switch (sourceFormat) {
    case SOURCE_FORMAT.PROMPT_MANAGER_BUNDLE:
      break
    case SOURCE_FORMAT.OPENAI_API_PRESET:
    case SOURCE_FORMAT.PROMPT_MANAGER_FLAT:
      for (const key of OPENAI_PRESET_KEYS) paths.add(key)
      break
    case SOURCE_FORMAT.INSTRUCT_TEMPLATE:
      for (const key of INSTRUCT_TEMPLATE_KEYS) paths.add(key)
      break
    case SOURCE_FORMAT.SYSTEM_PROMPT_TEMPLATE:
      for (const key of SYSTEM_PROMPT_TEMPLATE_KEYS) paths.add(key)
      break
    case SOURCE_FORMAT.CONTEXT_TEMPLATE:
      for (const key of CONTEXT_TEMPLATE_KEYS) paths.add(key)
      break
    case SOURCE_FORMAT.TEXTGEN_PRESET:
      for (const key of TEXTGEN_PRESET_KEYS) paths.add(key)
      break
    default:
      break
  }

  return { paths, checked, degraded }
}

/**
 * 一个具体路径是否被已知模板覆盖。
 *
 * 三种命中方式：完全相等（叶子）、是某个模板的前缀（容器，如 `data.prompts`）、
 * 或后面接数组下标（容器，如 `data.prompts` 对应模板 `data.prompts[].identifier`）。
 *
 * @param {string} path - 具体路径（数组下标已写成 `[]`）。
 * @param {Set<string>} templates - 已知模板集合。
 * @returns {boolean} 已知返回 `true`。
 */
function isKnownPath(path, templates) {
  if (templates.has(path)) return true
  for (const template of templates) {
    if (template.startsWith(`${path}.`) || template.startsWith(`${path}[`)) return true
  }
  return false
}

/**
 * 用**自有可枚举数据属性**写入一个键。
 *
 * `out[key] = value` 对 `key === '__proto__'` 不是赋值，而是触发原型设置器：
 * `JSON.parse('{"__proto__":{"a":1}}')` 造出的是一个**自有**属性（规范里
 * `JSON.parse` 用 `CreateDataProperty`），可一旦经 `out[key] = …` 搬运，值就变成
 * 了新对象的原型 —— 键从 `Object.keys`/`JSON.stringify` 里消失，值却仍然能通过
 * 原型链读到。后果有两条，都不轻：
 *
 * 1. **静默丢字段**：`normalizePreset` 把 `__proto__` 记进了 `unknownFields`
 *    （声称"未知字段已原样保留"），而 `exportNormalized` 的 `JSON.stringify`
 *    里没有这个键 —— 报告说保留了，导出的文件里没有；
 * 2. **原型污染**：`normalized.polluted` 会读到攻击者给的值，任何按
 *    `record.normalized.xxx` 取值并当作配置用的下游代码都拿到它。
 *
 * `Object.defineProperty` 走的是 `CreateDataProperty` 语义，与 `JSON.parse` 一致。
 *
 * @param {Record<string, unknown>} target - 目标对象。
 * @param {string} key - 键名（来自被导入的文件，不可信）。
 * @param {unknown} value - 键值。
 * @returns {void}
 */
function defineKey(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

/**
 * 规范化一份预设：已知字段照留，**未知字段原样保留**并登记路径。
 *
 * 递归规则（数组下标在路径里一律写成 `[]`）：
 * 1. 数组 → 逐元素递归，路径追加 `[]`；
 * 2. 普通对象 → 逐键递归，键已知就继续往下走；
 * 3. 键**未知** → 整个子树原样搬运，并把该路径记进 `unknownFields`，
 *    子树内部的键不再单独登记（只记最外层未知路径，避免一个扩展块刷出十几条）。
 *
 * 本函数是纯函数：不改动入参，返回值是新对象树。
 *
 * @param {unknown} value - 解析后的 JSON 值。
 * @param {string} sourceFormat - 见 `preset-formats.js` 的 `SOURCE_FORMAT`。
 * @returns {{normalized: unknown, unknownFields: string[], checked: boolean, degraded: boolean}} 规范化结果。
 */
export function normalizePreset(value, sourceFormat) {
  const { paths, checked, degraded } = knownPathsFor(sourceFormat)
  /** @type {Set<string>} */
  const unknown = new Set()

  /**
   * 递归搬运。
   * @param {unknown} node - 当前节点。
   * @param {string} path - 当前节点的路径模板。
   * @returns {unknown} 新节点。
   */
  const walk = (node, path) => {
    if (Array.isArray(node)) {
      return node.map((item) => walk(item, `${path}[]`))
    }
    if (!isPlainObject(node)) return node
    /** @type {Record<string, unknown>} */
    const out = {}
    for (const key of Object.keys(node)) {
      const childPath = path === '' ? key : `${path}.${key}`
      if (!checked || isKnownPath(childPath, paths)) {
        defineKey(out, key, walk(node[key], childPath))
      } else {
        unknown.add(childPath)
        defineKey(out, key, node[key])
      }
    }
    return out
  }

  return {
    normalized: walk(value, ''),
    unknownFields: [...unknown].sort(),
    checked,
    degraded,
  }
}

// --------------------------------------------------------------------------
// 创建修订
// --------------------------------------------------------------------------

/**
 * 一份修订记录（{@link createRevision} 的返回值，也是落盘 `r<NNN>.json` 的内容）。
 *
 * @typedef {object} PresetRevisionRecord
 * @property {string} id - 稳定预设 id。
 * @property {number} revision - 修订号，从 1 开始。
 * @property {string} rawHash - 原始文本的 sha256，**裸十六进制**（无 `sha256:` 前缀）。
 * @property {string} sourceName - 原始文件名，仅用于展示。
 * @property {string} sourceFormat - 见 `preset-formats.js` 的 `SOURCE_FORMAT`。
 * @property {unknown} normalized - 规范化副本（未知字段已保留）。
 * @property {string[]} unknownFields - 未知字段路径（模板形式，已排序去重）。
 * @property {string} createdAt - ISO 8601 时间戳。
 * @property {string} rawText - 原始文本（**逐字节可导出的原件**）。
 * @property {string} [projectId] - 作品 id。
 * @property {number} rawBytes - 原始文本的 UTF-8 字节数。
 * @property {string[]} warnings - 稳定告警码列表。
 */

/**
 * 由原始文本创建一份**修订记录**（不落盘）。
 *
 * 纯函数：同一组入参永远得到同一个 `id` / `rawHash` / `normalized`。
 * **修订号不在这里自增**：`revision` 缺省为 1，真正的自增由
 * {@link saveRevision} 在写入时分配（它才知道仓库里已经有什么），调用方也可以
 * 先用 {@link nextRevisionNumber} 或传 `existingRevisions` 预判。
 *
 * 拒绝条件（稳定码，见 {@link PRESET_ERROR_CODES}）：
 * - `sourceName` 缺失 / 不是字符串 / 去空白后为空 → `SOURCE_NAME_REQUIRED`；
 * - `rawText` 不是字符串 → `RAW_TEXT_NOT_STRING`；
 * - `rawText` 去 BOM 后不是合法 JSON → `RAW_TEXT_NOT_JSON`；
 * - `rawFormat` 既不是缺省值（`undefined` / `null` / `''`）也不是字符串 → `RAW_FORMAT_NOT_STRING`。
 *
 * `rawFormat` 缺省时用 `preset-formats.js` 的 `classifyPreset` 自动判定，并记
 * `SOURCE_FORMAT_AUTO` 告警；给了字符串但不在取值清单里则照用并记
 * `SOURCE_FORMAT_UNRECOGNIZED`（不猜也不拒，交给上层决定）。
 *
 * @param {object} options - 入参。
 * @param {string} options.sourceName - 原始文件名（仅展示用，参与 id 计算）。
 * @param {string} options.rawText - 原始文件文本，逐字节保留。
 * @param {string} [options.rawFormat] - 来源格式；缺省自动判定。
 * @param {string} [options.projectId] - 作品 id。
 * @param {string|Date} [options.now] - 创建时间；缺省取当前时间。
 * @param {number} [options.revision] - 指定修订号；缺省 1。
 * @param {number[]} [options.existingRevisions] - 已知修订号；`revision` 未给时取 max+1。
 * @returns {PresetRevisionRecord} 修订记录（未落盘）。
 * @throws {Error} 见上方拒绝条件。
 */
export function createRevision(options) {
  if (!isPlainObject(options)) {
    throw presetError(PRESET_ERROR_CODES.SOURCE_NAME_REQUIRED, 'createRevision 需要 { sourceName, rawText, rawFormat } 入参对象')
  }
  const { sourceName, rawText, rawFormat, projectId, now, revision, existingRevisions } = options

  if (typeof sourceName !== 'string' || sourceName.trim() === '') {
    throw presetError(
      PRESET_ERROR_CODES.SOURCE_NAME_REQUIRED,
      `sourceName 必须是非空字符串（实际 ${sourceName === null ? 'null' : typeof sourceName}）`,
    )
  }
  if (typeof rawText !== 'string') {
    throw presetError(
      PRESET_ERROR_CODES.RAW_TEXT_NOT_STRING,
      `rawText 必须是字符串（实际 ${rawText === null ? 'null' : typeof rawText}）`,
    )
  }

  let parsed
  try {
    parsed = JSON.parse(stripBom(rawText))
  } catch (error) {
    throw presetError(PRESET_ERROR_CODES.RAW_TEXT_NOT_JSON, `rawText 不是合法 JSON：${error.message}`)
  }

  /** @type {string[]} */
  const warnings = []

  let sourceFormat
  if (rawFormat === undefined || rawFormat === null || rawFormat === '') {
    sourceFormat = classifyPreset(parsed).sourceFormat
    warnings.push(PRESET_WARNING_CODES.SOURCE_FORMAT_AUTO)
  } else if (typeof rawFormat !== 'string') {
    throw presetError(
      PRESET_ERROR_CODES.RAW_FORMAT_NOT_STRING,
      `rawFormat 必须是字符串或缺省（实际 ${typeof rawFormat}）`,
    )
  } else {
    sourceFormat = rawFormat
    if (!ALL_SOURCE_FORMATS.includes(rawFormat)) {
      warnings.push(PRESET_WARNING_CODES.SOURCE_FORMAT_UNRECOGNIZED)
    }
  }

  const { normalized, unknownFields, checked, degraded } = normalizePreset(parsed, sourceFormat)
  if (!checked) warnings.push(PRESET_WARNING_CODES.UNKNOWN_FIELDS_NOT_CHECKED)
  if (degraded) warnings.push(PRESET_WARNING_CODES.FIELD_CATALOG_UNAVAILABLE)

  const numbers = Array.isArray(existingRevisions)
    ? existingRevisions.filter((value) => Number.isInteger(value) && value >= 1)
    : []
  const number = Number.isInteger(revision) && revision >= 1
    ? revision
    : (numbers.length > 0 ? Math.max(...numbers) + 1 : 1)

  return {
    id: presetId(sourceName, projectId),
    revision: number,
    rawHash: sha256Text(rawText),
    sourceName,
    sourceFormat,
    normalized,
    unknownFields,
    createdAt: toIsoTimestamp(now),
    rawText,
    projectId: projectId ?? '',
    rawBytes: Buffer.byteLength(rawText, 'utf8'),
    warnings,
  }
}

/**
 * 把 `now` 归一成 ISO 8601 字符串。
 *
 * @param {string|Date|undefined} now - 时间；`Date` 取 `toISOString()`，字符串原样返回。
 * @returns {string} ISO 8601 时间戳。
 */
function toIsoTimestamp(now) {
  if (now instanceof Date) return now.toISOString()
  if (typeof now === 'string' && now !== '') return now
  return new Date().toISOString()
}

// --------------------------------------------------------------------------
// 仓库读写
// --------------------------------------------------------------------------

/**
 * 列出某个预设 id 下的全部修订号（升序）。
 *
 * **直接扫目录**，不读 `meta.json`：meta 是派生索引，写坏或缺失都不影响本函数，
 * 也不会出现「meta 说有、盘上没有」的幻影修订。
 *
 * @param {string} root - 作品根目录。
 * @param {string} id - 稳定预设 id。
 * @returns {number[]} 升序修订号；目录不存在返回 `[]`。
 */
export function listRevisions(root, id) {
  const dir = presetDir(root, id)
  if (!existsSync(dir)) return []
  const numbers = []
  for (const entry of readdirSync(dir)) {
    const number = revisionFromFileName(entry)
    if (number !== null) numbers.push(number)
  }
  return numbers.sort((a, b) => a - b)
}

/**
 * 某个预设 id 的下一个可用修订号（`max + 1`；无修订时为 1）。
 *
 * @param {string} root - 作品根目录。
 * @param {string} id - 稳定预设 id。
 * @returns {number} 下一个修订号。
 */
export function nextRevisionNumber(root, id) {
  const numbers = listRevisions(root, id)
  return numbers.length === 0 ? 1 : Math.max(...numbers) + 1
}

/**
 * 读取一条修订记录（含原件文本）。
 *
 * 返回对象 = 落盘的修订记录 + `rawText`（从 `r<NNN>.raw.txt` 按**字节**读回后解码，
 * 因此 BOM 与 CRLF 都原样保留）+ `files`（三个文件路径）。
 *
 * @param {string} root - 作品根目录。
 * @param {string} id - 稳定预设 id。
 * @param {number} [revision] - 修订号；缺省取最新一条。
 * @returns {PresetRevisionRecord & {files: {revision: string, raw: string, meta: string}}} 修订记录。
 * @throws {Error} `PRESET_NOT_FOUND`（该 id 无任何修订）/ `REVISION_NOT_FOUND`（指定修订号不存在）/ `REVISION_UNREADABLE`。
 */
export function loadRevision(root, id, revision) {
  const numbers = listRevisions(root, id)
  if (numbers.length === 0) {
    throw presetError(PRESET_ERROR_CODES.PRESET_NOT_FOUND, `预设不存在或没有修订：${id}`)
  }
  const target = revision === undefined || revision === null ? numbers[numbers.length - 1] : revision
  if (!numbers.includes(target)) {
    throw presetError(
      PRESET_ERROR_CODES.REVISION_NOT_FOUND,
      `预设 ${id} 没有修订 r${revisionToken(target)}；现有修订：${numbers.join(', ')}`,
    )
  }

  const dir = presetDir(root, id)
  const normalizedPath = join(dir, revisionFileName(target))
  const rawPath = join(dir, rawFileName(target))
  const record = readJsonStrict(normalizedPath)
  if (!isPlainObject(record)) {
    throw presetError(PRESET_ERROR_CODES.REVISION_UNREADABLE, `修订文件缺失或不是对象：${normalizedPath}`)
  }

  const bytes = readBytesIfExists(rawPath)
  if (bytes === undefined) {
    throw presetError(PRESET_ERROR_CODES.REVISION_UNREADABLE, `原件缺失：${rawPath}`)
  }

  return {
    ...record,
    rawText: bytes.toString('utf8'),
    files: { revision: normalizedPath, raw: rawPath, meta: join(dir, META_FILE_NAME) },
  }
}

/**
 * 写入一条修订。
 *
 * 契约（不可变性）：
 * - **永不覆盖**已存在的修订号。若传入记录的 `revision` 已被占用，则改用
 *   {@link nextRevisionNumber} 分配的新号；返回的 `revision` 是**实际落盘的号**。
 *   占用是**独占创建**出来的（见 {@link reserveRevisionSlot}），所以"已被占用"既包括
 *   盘上有 `r<NNN>.json`，也包括只剩一份原件占位的情形；两个进程同时保存同一份预设
 *   也不会选中同一个号。
 * - `rawHash` 必须与 `rawText` 相符（否则 `REVISION_INVALID`）：摘要与原件成对落盘，
 *   {@link verifyRevision} 才不会在刚保存完就判失败。
 * - 原件与规范化副本分别原子写，随后重建 `meta.json`。中途中断只会留下一个
 *   孤立的修订文件，而 {@link listRevisions} 扫目录，所以它仍然可读。
 *
 * @param {string} root - 作品根目录。
 * @param {PresetRevisionRecord} revision - {@link createRevision} 的返回值。
 * @param {object} [options] - 可选项。
 * @param {string|Date} [options.now] - 覆盖 `updatedAt`；缺省取当前时间。
 * @returns {PresetRevisionRecord & {files: {revision: string, raw: string, meta: string}}} 实际落盘的记录。
 * @throws {Error} `REVISION_INVALID`（记录形状不对）/ `WRITE_FAILED`（原子写失败）。
 */
export function saveRevision(root, revision, options = {}) {
  if (!isPlainObject(revision) || typeof revision.id !== 'string' || revision.id === '') {
    throw presetError(PRESET_ERROR_CODES.REVISION_INVALID, 'saveRevision 需要 createRevision 产出的记录（缺 id）')
  }
  if (typeof revision.rawText !== 'string') {
    throw presetError(PRESET_ERROR_CODES.REVISION_INVALID, '记录缺少 rawText，无法保存原件')
  }
  if (typeof revision.rawHash !== 'string' || revision.rawHash === '') {
    throw presetError(PRESET_ERROR_CODES.REVISION_INVALID, '记录缺少 rawHash')
  }
  // 摘要与原件必须成对落盘：`verifyRevision` 读回 `r<NNN>.raw.txt` 再与记录里的
  // `rawHash` 比。若这里照抄调用方给的 `rawHash` 而不看 `rawText`，一份"创建后又改过
  // 正文"的记录会带着对不上的摘要落盘，于是**刚存进去的修订立刻自检失败**，而且失败
  // 的原因与"盘上那份原件被外部改过"完全无法区分 —— 自检入口就此失去意义。
  const actualHash = sha256Text(revision.rawText)
  if (actualHash !== revision.rawHash) {
    throw presetError(
      PRESET_ERROR_CODES.REVISION_INVALID,
      `记录的 rawHash 与 rawText 不一致（记录 ${revision.rawHash}，实算 ${actualHash}）：`
      + '保存后 verifyRevision 会立刻判定失败，且无法与「原件被外部改动」区分',
    )
  }

  const id = revision.id
  const dir = presetDir(root, id)
  const requested = Number.isInteger(revision.revision) && revision.revision >= 1 ? revision.revision : 1
  const slot = reserveRevisionSlot(root, id, requested)
  const number = slot.number
  const rawPath = slot.rawPath
  const normalizedPath = slot.normalizedPath
  const metaPath = join(dir, META_FILE_NAME)

  /** @type {PresetRevisionRecord} */
  const stored = {
    id,
    revision: number,
    rawHash: revision.rawHash,
    sourceName: revision.sourceName,
    sourceFormat: revision.sourceFormat,
    normalized: revision.normalized,
    unknownFields: Array.isArray(revision.unknownFields) ? [...revision.unknownFields] : [],
    createdAt: revision.createdAt,
    projectId: revision.projectId ?? '',
    rawBytes: typeof revision.rawBytes === 'number'
      ? revision.rawBytes
      : Buffer.byteLength(revision.rawText, 'utf8'),
    warnings: Array.isArray(revision.warnings) ? [...revision.warnings] : [],
    rawFile: rawFileName(number),
    normalizedFile: revisionFileName(number),
  }

  try {
    atomicWriteText(rawPath, revision.rawText)
    atomicWriteJson(normalizedPath, stored)
  } catch (error) {
    // 占位是我们刚建的：正文没写成时把它删掉，免得留下一个看不见的空原件。
    // 记录文件已经落盘时不动它——那一份修订是完整的，删原件反而毁掉它。
    try {
      if (!existsSync(normalizedPath)) unlinkSync(rawPath)
    } catch {
      // 清理失败不该盖掉真正的根因。
    }
    throw error
  }
  rebuildPresetMeta(root, id, { now: options.now })

  return {
    ...stored,
    rawText: revision.rawText,
    files: { revision: normalizedPath, raw: rawPath, meta: metaPath },
  }
}

/**
 * 修订号分配的上限：一个塞满孤儿占位文件的目录不该把分配循环变成死循环。
 *
 * @type {number}
 */
const REVISION_ALLOCATION_LIMIT = 10000

/**
 * 占用一个**尚未存在**的修订槽位，返回实际可用的修订号与两个目标路径。
 *
 * 为什么不能只做 `taken.includes(requested) ? next : requested`：那是一次
 * "先查后写"。查到盘上没有 `r001.json`，并不等于 `r001.raw.txt` 也没人占——
 * {@link listRevisions} 只认 `r<NNN>.json`，所以一次中断的保存（原件写完、记录还没写）
 * 会留下一个**对分配逻辑完全隐形**的原件；下一次保存于是选中 1 号，`atomicWriteText`
 * 把那份原件直接换掉，作者导入的原文就此消失，而模块的契约写的是"永不覆盖"。
 * 两个进程同时导入同一份预设是同一个窗口的另一种走法：两边都算出 1 号，后写的那个
 * 静默覆盖先写的。
 *
 * 这里改用文件系统自己做互斥：`openSync(rawPath, 'wx')` 是**独占创建**，跨进程也只有
 * 一个赢家。EEXIST 就换下一个号重来，于是"分配"这一步本身是原子的，不再依赖任何
 * 先查后写。
 *
 * @param {string} root - 作品根目录。
 * @param {string} id - 预设 id（已由 `presetDir` 校验）。
 * @param {number} requested - 调用方希望的修订号。
 * @returns {{number: number, rawPath: string, normalizedPath: string}} 占到的槽位。
 * @throws {Error} `WRITE_FAILED`：无法创建目录或连续冲突超过上限。
 */
function reserveRevisionSlot(root, id, requested) {
  const dir = presetDir(root, id)
  mkdirSync(dir, { recursive: true })
  const taken = listRevisions(root, id)
  let number = taken.includes(requested) ? nextRevisionNumber(root, id) : requested

  for (let attempt = 0; attempt < REVISION_ALLOCATION_LIMIT; attempt += 1) {
    if (taken.includes(number)) {
      number += 1
      continue
    }
    const rawPath = join(dir, rawFileName(number))
    let handle
    try {
      handle = openSync(rawPath, 'wx')
    } catch (error) {
      if (error?.code === 'EEXIST') {
        number += 1
        continue
      }
      const failure = presetError(
        PRESET_ERROR_CODES.WRITE_FAILED,
        `无法占用修订 r${revisionToken(number)} 的原件槽位：${rawPath}`,
      )
      failure.cause = error
      throw failure
    }
    closeSync(handle)
    return { number, rawPath, normalizedPath: join(dir, revisionFileName(number)) }
  }

  throw presetError(
    PRESET_ERROR_CODES.WRITE_FAILED,
    `连续 ${REVISION_ALLOCATION_LIMIT} 个修订号都无法占用，目录可能已损坏：${dir}`,
  )
}

/**
 * 重建某个预设的索引文件 `meta.json`。
 *
 * 索引内容完全由目录扫描得出，所以它是**可重建的派生数据**：删掉它、写坏它，
 * 都只影响 `readPresetMeta` 的便利性，不影响修订本身。
 *
 * @param {string} root - 作品根目录。
 * @param {string} id - 稳定预设 id。
 * @param {object} [options] - 可选项。
 * @param {string|Date} [options.now] - 覆盖 `updatedAt`。
 * @returns {object|undefined} 重建后的索引对象；该 id 没有任何修订时返回 `undefined`。
 */
export function rebuildPresetMeta(root, id, options = {}) {
  const numbers = listRevisions(root, id)
  if (numbers.length === 0) return undefined

  const dir = presetDir(root, id)
  /** @type {Array<Record<string, unknown>>} */
  const revisions = []
  for (const number of numbers) {
    const record = readJsonStrict(join(dir, revisionFileName(number)))
    if (!isPlainObject(record)) continue
    revisions.push({
      revision: number,
      rawHash: record.rawHash,
      sourceFormat: record.sourceFormat,
      sourceName: record.sourceName,
      projectId: record.projectId ?? '',
      createdAt: record.createdAt,
      rawBytes: record.rawBytes,
      unknownFields: Array.isArray(record.unknownFields) ? record.unknownFields : [],
      rawFile: rawFileName(number),
      normalizedFile: revisionFileName(number),
    })
  }

  const latest = revisions[revisions.length - 1]
  const meta = {
    id,
    sourceName: latest === undefined ? '' : latest.sourceName,
    projectId: latest === undefined ? '' : (latest.projectId ?? ''),
    latestRevision: latest === undefined ? 0 : latest.revision,
    revisionCount: revisions.length,
    createdAt: revisions[0]?.createdAt ?? '',
    updatedAt: toIsoTimestamp(options.now),
    revisions,
  }
  atomicWriteJson(join(dir, META_FILE_NAME), meta)
  return meta
}

/**
 * 读取某个预设的索引 `meta.json`。
 *
 * @param {string} root - 作品根目录。
 * @param {string} id - 稳定预设 id。
 * @returns {object|undefined} 索引对象，或 `undefined`（文件不存在）。
 * @throws {Error} `REVISION_UNREADABLE`（文件存在但不是合法 JSON）。
 */
export function readPresetMeta(root, id) {
  const value = readJsonStrict(join(presetDir(root, id), META_FILE_NAME))
  return value === undefined ? undefined : value
}

/**
 * 列出仓库里的全部预设（按 id 升序）。
 *
 * **能力三态随行返回**（`recognizable` / `importable` / `runnable`，外加 `sourceValid`）。
 * 它们由 `classifyPreset` 在**已经读进来的**规范化副本上算出，不额外读盘 —— 这个函数本来
 * 就为每一条 `loadRevision` 过一次。
 *
 * 为什么必须随行：库列表此前只有一个「兼容」标识，而「能识别」「能导入」「能运行」是三件
 * 不同的事。一份 Prompt Manager bundle 的 `data.prompts` 是对象时，酒馆自己的校验会放行、
 * 插件能识别也能导入，**但下一步的管线会崩** —— 合成一个绿色标识就等于把第三种状态说成
 * 前两种。分开之后，库列表上的徽标与导入预览说的是同一件事。
 *
 * @param {string} root - 作品根目录。
 * @returns {Array<{id: string, sourceName: string, latestRevision: number, revisionCount: number, unknownFields: string[], recognizable: boolean, importable: boolean, runnable: boolean, sourceValid: boolean|null}>} 预设摘要列表。
 */
export function listPresets(root) {
  const dir = presetsDir(root)
  if (!existsSync(dir)) return []
  /** @type {Array<{id: string, sourceName: string, latestRevision: number, revisionCount: number, unknownFields: string[], recognizable: boolean, importable: boolean, runnable: boolean, sourceValid: boolean|null}>} */
  const out = []
  for (const entry of readdirSync(dir)) {
    // 仓库根下只认「能安全当目录名」的条目：别人往里放个 `.DS_Store`、一个临时
    // 目录或一个含尾点的名字，不该让整份预设清单报错（`presetDir` 会拒绝它们）。
    // 这些条目本来也进不了清单——`listRevisions` 只认 `r<NNN>.json`。
    if (!isSafePresetId(entry)) continue
    const numbers = listRevisions(root, entry)
    if (numbers.length === 0) continue
    const latest = loadRevision(root, entry, numbers[numbers.length - 1])
    // 分类失败不能让整份清单消失：一个读得出但算不出的预设，应该以「三态未知」出现在列表里，
    // 而不是让作者看不到自己其余的预设。未知 = 三个 `false` + `sourceValid: null`，
    // 与「已知不能运行」在界面上是两句话，所以 `sourceValid` 保留 `null`。
    let classification = null
    try {
      classification = classifyPreset(latest.normalized)
    } catch {
      classification = null
    }
    out.push({
      id: entry,
      sourceName: latest.sourceName,
      latestRevision: latest.revision,
      revisionCount: numbers.length,
      unknownFields: latest.unknownFields,
      recognizable: classification?.recognizable === true,
      importable: classification?.importable === true,
      runnable: classification?.runnable === true,
      sourceValid: typeof classification?.sourceValid === 'boolean' ? classification.sourceValid : null,
    })
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

// --------------------------------------------------------------------------
// 导出
// --------------------------------------------------------------------------

/**
 * 导出**原件**：返回导入时的原始文本，逐字节相同（含 BOM 与 CRLF）。
 *
 * 「未修改导出」用这个：它不经过任何字段映射，也不重新序列化。
 *
 * @param {string} root - 作品根目录。
 * @param {string} id - 稳定预设 id。
 * @param {number} [revision] - 修订号；缺省取最新一条。
 * @returns {string} 原始文本。
 * @throws {Error} 见 {@link loadRevision}。
 */
export function exportRaw(root, id, revision) {
  return loadRevision(root, id, revision).rawText
}

/**
 * 导出**规范化副本**：按字段映射回写的 JSON 文本，**未知字段一并保留**。
 *
 * 序列化是确定性的（2 空格缩进 + 排序键 + 末尾换行，与 `lib/fsx` 的
 * `atomicWriteJson` 同源），所以同一修订每次导出得到同一段文本。
 * 未知字段不丢，但**顺序可能被排序**——JSON 对象键序无语义，字段值才是契约。
 *
 * @param {string} root - 作品根目录。
 * @param {string} id - 稳定预设 id。
 * @param {number} [revision] - 修订号；缺省取最新一条。
 * @returns {string} 规范化后的 JSON 文本。
 * @throws {Error} 见 {@link loadRevision}。
 */
export function exportNormalized(root, id, revision) {
  const record = loadRevision(root, id, revision)
  return `${JSON.stringify(record.normalized, null, 2)}\n`
}

/**
 * 校验一条修订的原件是否仍然与记录的 `rawHash` 一致。
 *
 * 这是第 8.2 节「旧任务引用不可变修订」的自检入口：旧任务保存了
 * `(id, revision)`，随时可以回来确认盘上那份原件没被改动过。
 *
 * @param {string} root - 作品根目录。
 * @param {string} id - 稳定预设 id。
 * @param {number} [revision] - 修订号；缺省取最新一条。
 * @returns {{id: string, revision: number, expectedHash: string, actualHash: string, bytes: number, ok: boolean}} 校验结果。
 * @throws {Error} 见 {@link loadRevision}。
 */
export function verifyRevision(root, id, revision) {
  const record = loadRevision(root, id, revision)
  const actualHash = sha256Text(record.rawText)
  return {
    id: record.id,
    revision: record.revision,
    expectedHash: record.rawHash,
    actualHash,
    bytes: Buffer.byteLength(record.rawText, 'utf8'),
    ok: actualHash === record.rawHash,
  }
}

// --------------------------------------------------------------------------
// 删除
// --------------------------------------------------------------------------

/**
 * 删除**整个预设 id**（连同它的全部修订），不是删除单个修订。
 *
 * 第 6.3 节的「删除」语义作用在预设上：删一个修订会留下没有意义的空壳，
 * 所以本模块不提供单修订删除。目录整体 `rm -rf`，随后 `listRevisions` 返回 `[]`。
 *
 * @param {string} root - 作品根目录。
 * @param {string} id - 稳定预设 id。
 * @returns {{id: string, removedRevisions: number[]}} 被删掉的修订号（升序）。
 * @throws {Error} `PRESET_NOT_FOUND`（该 id 不存在）/ `WRITE_FAILED`（删除失败）。
 */
export function deleteRevision(root, id) {
  const dir = presetDir(root, id)
  const numbers = listRevisions(root, id)
  if (!existsSync(dir)) {
    throw presetError(PRESET_ERROR_CODES.PRESET_NOT_FOUND, `预设不存在：${id}`)
  }
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch (error) {
    const failure = presetError(PRESET_ERROR_CODES.WRITE_FAILED, `删除预设目录失败：${dir}`)
    failure.cause = error
    throw failure
  }
  return { id, removedRevisions: numbers }
}
