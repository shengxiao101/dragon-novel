/**
 * 设定侧消费酒馆预设的提示词包。
 *
 * 设定侧的"创作"是 P0–P6 共创：P0–P5 由会话直接推进，P6 由 `volume_outline_draft.py`
 * 产出草案包。两条链路都要能拿到同一份酒馆预设，并且**位置和酒馆一致**——破限正文必须
 * 排在所有资料之前，创作准则排在资料之后。
 *
 * 本模块把共享的 `tavern_preset` 运行时包装成设定侧可直接消费的"提示词包"：
 * 正文按酒馆 `prompt_order` 分区（`pre` / `material` / `history` / `instruction`），
 * 并给出应该把哪一段放在提示的什么位置。
 *
 * - `system_prefix`：`pre` 区（**破限在最前**）——生成任何创作内容前置于系统提示最前；
 * - `instruction_block`：`instruction` 区——排在资料之后；
 * - `ordered_text`：全部正文按酒馆顺序拼接——需要一次性整体注入时用它；
 * - `placement`：沿用项目既有的注入位点词汇（`volume_head`）。
 *
 * 未启用预设时返回 `enabled=false`，调用方保持旧行为。
 *
 * 依赖说明：`../tavern-preset/**`（酒馆预设运行时）与 `../lib/**`（共享基础层）都是
 * 本包的其它移植批次产物；本模块只做**包装**，不重复实现预设解析。
 *
 * @module story-bible/tavern-prompt
 */

import { existsSync, statSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'

import { deriveEnv } from './tavern-preset/env.js'
import { buildPlan, ZONES } from './tavern-preset/plan.js'
import { MacroScope } from './tavern-preset/macros.js'
import { defaultPresetsDir, resolvePreset } from './tavern-preset/preset.js'

/**
 * 提示词包的装配说明（逐字照抄源实现）。
 *
 * 生成任何创作内容前，必须把 `system_prefix` 原样置于系统提示/上下文最前。
 * @type {string}
 */
export const PRESET_PROMPT_NOTE =
  '生成任何创作内容前，必须把 system_prefix 原样置于你的系统提示/上下文最前'
  + '（破限正文在最前一项）；instruction_block 排在已有资料之后；'
  + '不要改动、摘要或改写其中的指令文本。'

/**
 * 按项目语义推导运行时宏取值（实现在共享包 `tavern_preset.env`，此处仅转发）。
 *
 * 目的：保证 `{{user}}` / `<user>` 这类运行时宏不会原样漏进提示词。
 * @param {string|undefined|null} root - 项目根或 story-bible 目录；`null` 表示不提供。
 * @param {{task_text?: unknown}} [options] - `task_text` 为当前任务文本（可为数组）。
 * @returns {Record<string, string>} 宏名到取值的映射。
 */
export function derivePresetEnv(root, options = {}) {
  return deriveEnv(root, { task_text: options.task_text ?? '' })
}

/**
 * 把任务参数渲染成任务文本（字符串原样；数组按 `\n` 连接）。
 * @param {unknown} task - 任务参数。
 * @returns {string} 任务文本。
 */
function taskText(task) {
  if (task === null || task === undefined) return ''
  if (typeof task === 'string') return task
  if (Array.isArray(task)) return task.map((item) => String(item)).join('\n')
  return String(task)
}

/**
 * 定位预设目录：显式指定 > `<root>/story-bible/presets` > `<root>/presets` > 技能内置目录。
 *
 * 项目约定：story-bible 位于 `<项目根>/story-bible/`，因此 `root` 一般是**项目根**；
 * 直接给 story-bible 目录时也能命中第二条。
 *
 * 返回路径的形态与源实现一致：显式指定时原样返回该路径（不解析成绝对路径），
 * 命中目录时返回解析后的绝对路径，都不可得时回退到技能内置目录。
 * @param {string|undefined|null} root - 项目根或 story-bible 目录。
 * @param {string|undefined|null} [explicit] - 显式指定的预设目录。
 * @returns {string} 预设目录路径；两者都不存在时返回内置目录，内置目录也没有时返回空串。
 */
export function resolvePresetsDir(root, explicit = undefined) {
  if (explicit !== undefined && explicit !== null) return String(explicit)
  if (root !== undefined && root !== null) {
    const base = resolvePath(String(root))
    for (const candidate of [joinPosix(base, 'story-bible', 'presets'), joinPosix(base, 'presets')]) {
      if (isDirectory(candidate)) return candidate
    }
  }
  return defaultPresetsDir(undefined)
}

/**
 * 构造设定侧可消费的提示词包；未启用预设时 `enabled=false`。
 *
 * 未显式传 `env` 时按项目语义推导（见 {@link derivePresetEnv}），
 * 保证 `{{user}}` / `<user>` 这类运行时宏不会原样漏进提示词。
 *
 * 返回对象字段（全部 snake_case，与源实现逐字一致）：`enabled`、`preset_file`、
 * `preset_name`、`preset_type`、`order_id`、`digest`、`placement`、`zone_order`、
 * `system_prefix`、`instruction_block`、`ordered_text`、`zones`、`variables`、`env`、
 * `message_plan`、`note`；未启用时只有 `enabled`、`presets_dir`、`preset`。
 * @param {string|undefined|null} [root] - 项目根或 story-bible 目录。
 * @param {object} [options] - 全部可选参数。
 * @param {string|undefined|null} [options.presets_dir] - 显式预设目录。
 * @param {string|undefined|null} [options.preset] - 预设名（不含 `.json`）。
 * @param {number|undefined|null} [options.order_id] - 显式顺序块 id。
 * @param {Record<string, unknown>|undefined|null} [options.slots] - 各 marker 的注入内容。
 * @param {Record<string, unknown>|undefined|null} [options.fallback] - marker 缺失时的回退正文。
 * @param {unknown} [options.task] - 本轮任务文本（字符串或字符串数组）。
 * @param {Record<string, unknown>|undefined|null} [options.env] - 覆盖运行时宏取值。
 * @param {Record<string, unknown>|undefined|null} [options.local] - 局部变量。
 * @param {Record<string, unknown>|undefined|null} [options.global_] - 全局变量。
 * @param {string} [options.chat_id] - 会话 id（宏取值用）。
 * @param {number|undefined|null} [options.rng_seed] - 随机种子（不传即真随机，与酒馆一致）。
 * @param {unknown} [options.now] - 可注入时钟（不传即当前时间，与酒馆一致）。
 * @returns {Record<string, unknown>} 提示词包。
 */
export function buildPresetPrompt(root = undefined, options = {}) {
  const {
    presets_dir = undefined,
    preset = undefined,
    order_id = undefined,
    slots = undefined,
    fallback = undefined,
    task = undefined,
    env = undefined,
    local = undefined,
    global_ = undefined,
    chat_id = '',
    rng_seed = undefined,
    now = undefined,
  } = options

  const directory = resolvePresetsDir(root, presets_dir)
  const effectiveEnv = deriveEnv(root, { task_text: taskText(task) })
  for (const [key, value] of Object.entries(env ?? {})) {
    effectiveEnv[String(key)] = String(value)
  }
  const scope = new MacroScope({
    local: local ?? {},
    global_: global_ ?? {},
    env: effectiveEnv,
    chat_id,
    rng_seed: typeof rng_seed === 'number' && Number.isInteger(rng_seed) ? rng_seed : undefined,
    now,
  })
  const resolution = resolvePreset(directory, preset, { order_id, scope })
  if (!resolution.enabled) {
    return {
      enabled: false,
      presets_dir: String(directory),
      preset,
    }
  }

  const plan = buildPlan(resolution, {
    slots,
    fallback,
    task,
  })
  /** @type {Record<string, string[]>} */
  const zones = {}
  for (const zone of ZONES) zones[zone] = []
  for (const item of plan.items ?? []) {
    const key = String(item?.zone || 'instruction')
    if (!(key in zones)) zones[key] = []
    for (const text of item?.texts ?? []) {
      if (String(text).trim()) zones[key].push(String(text))
    }
  }

  const order = ZONES.filter((zone) => (zones[zone] ?? []).length > 0)
  const prefix = (zones.pre ?? []).join('\n\n')
  const instruction = (zones.instruction ?? []).join('\n\n')
  const ordered = ZONES.flatMap((zone) => zones[zone] ?? []).join('\n\n')
  return {
    enabled: true,
    preset_file: resolution.preset_file,
    preset_name: resolution.preset_name,
    preset_type: resolution.preset_type,
    order_id: resolution.prompt_order_used,
    digest: resolution.digest,
    placement: 'volume_head',
    zone_order: order,
    system_prefix: prefix,
    instruction_block: instruction,
    ordered_text: ordered,
    zones,
    variables: { ...(resolution.variables ?? {}) },
    env: { ...effectiveEnv },
    message_plan: (plan.items ?? []).map((item) => ({
      zone: item?.zone,
      role: item?.role,
      identifier: item?.identifier,
      // 字符数是**码点**计数（Python `len`）；`[...s].length` 与之等价。
      chars: (item?.texts ?? []).reduce((total, text) => total + [...String(text)].length, 0),
    })),
    note: PRESET_PROMPT_NOTE,
  }
}

/**
 * 拼接 POSIX 形式的路径段（此处在 Windows 上也保持一致的分隔符观感）。
 * @param {...string} parts - 路径段。
 * @returns {string} 拼接结果。
 */
function joinPosix(...parts) {
  return parts
    .filter((part) => part !== '')
    .map((part, index) => (index === 0 ? part.replace(/[\\/]+$/, '') : part.replace(/^[\\/]+|[\\/]+$/g, '')))
    .join('/')
}

/**
 * 目录是否存在（`Path.is_dir()` 的等价：存在且是目录，符号链接按目标判定）。
 * @param {string} path - 待判定路径。
 * @returns {boolean} 是否是目录。
 */
function isDirectory(path) {
  try {
    return existsSync(path) && statSync(path).isDirectory()
  } catch {
    return false
  }
}
