import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWriteJson, atomicWriteBytes } from '../lib/fsx.js'
import { ensureSafeRoot } from '../lib/paths.js'
import { createWorkflowStore } from './workflow-v2-store.js'
import { PortraitComfyClient, portraitSize, MAX_PORTRAIT_BYTES } from './portrait-comfy-client.js'
import { characterHash } from './character-schema.js'

const defaults = () => ({
  revision: 0,
  url: 'http://127.0.0.1:8188',
  checkpoint: '',
  width: 768,
  height: 1024,
  steps: 24,
  cfg: 7,
  negative: 'low quality, blurry, watermark, text',
  workflow: '',
  promptStyle: 'auto',
})
const indexPath = '.novel-workshop/workflow-v2/portraits.json'
function localURL(value) {
  const url = URL.canParse(String(value)) ? new URL(String(value)) : new URL('about:blank')
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['', '/'].includes(url.pathname)
  )
    throw Error('请填写本机 ComfyUI 地址，例如 http://127.0.0.1:8188')
  return url.origin
}
function graph(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 262144) throw Error('API 工作流最多 256 KiB')
  if (!value.trim()) return null
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch {
    throw Error('API 工作流 JSON 无法解析')
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !Object.keys(parsed).length ||
    Object.values(parsed).some(
      (n) =>
        !n ||
        typeof n.class_type !== 'string' ||
        !n.inputs ||
        typeof n.inputs !== 'object' ||
        Array.isArray(n.inputs),
    )
  )
    throw Error('需要 ComfyUI 导出的 API 格式工作流，不是画布格式')

  if (!Object.values(parsed).some((n) => n.class_type === 'SaveImage'))
    throw Error('工作流需要 SaveImage 节点以返回 PNG 立绘')
  return parsed
}
// Follow actual API links backwards from SaveImage. A token on a disconnected
// node, filename or opposite conditioning branch cannot control this image.
function inspectOutput(nodes, id) {
  const pending = [[id, '']],
    seen = new Set(),
    used = new Set(),
    tokens = new Set(),
    misplaced = new Set()
  while (pending.length) {
    const [nodeId, branch] = pending.pop(),
      node = nodes[nodeId]
    const mark = JSON.stringify([nodeId, branch])
    if (seen.has(mark)) continue
    seen.add(mark)
    // Zeroed conditioning commonly shares the positive encoder in Flux graphs.
    // Its original text has no effect on that branch.
    if (node.class_type === 'ConditioningZeroOut') continue
    used.add(node)
    for (const [name, value] of Object.entries(node.inputs)) {
      if (name === 'filename_prefix') continue
      const side = ['positive', 'negative'].includes(name) ? name : branch
      if (
        Array.isArray(value) &&
        value.length === 2 &&
        Number.isInteger(value[1]) &&
        Object.hasOwn(nodes, value[0])
      ) {
        pending.push([String(value[0]), side])
      } else if (typeof value === 'string') {
        for (const token of ['prompt', 'negative', 'seed']) {
          if (!value.includes('{{' + token + '}}')) continue
          if ((side === 'negative' && token === 'prompt') || (side === 'positive' && token === 'negative'))
            misplaced.add(token)
          else tokens.add(token)
        }
      }
    }
  }
  return { id, tokens, misplaced, used: [...used] }
}
function capabilities(workflow, style = 'auto') {
  const nodes = graph(workflow)
  const outputs = nodes
    ? Object.keys(nodes)
        .filter((id) => nodes[id].class_type === 'SaveImage')
        .map((id) => inspectOutput(nodes, id))
    : []
  const output = outputs.find((o) => o.tokens.has('prompt') && !o.misplaced.size)
  if (!output && outputs.some((o) => o.misplaced.size))
    throw Error('工作流正负提示词位置相反，请检查采样器的输入连线')
  if (nodes && !output) throw Error('请将含 {{prompt}} 的正向节点连到最终 SaveImage 输出')
  const used = output?.used ?? []
  const dimensions = used.filter(
    (n) =>
      /^Empty.*LatentImage$/.test(n.class_type) &&
      Number.isInteger(n.inputs.width) &&
      Number.isInteger(n.inputs.height),
  )
  const natural = used.some((n) => ['CLIPTextEncodeFlux', 'FluxGuidance'].includes(n.class_type))
  return {
    resolvedStyle: style === 'auto' ? (natural ? 'natural' : 'tags') : style,
    ...(dimensions.length === 1
      ? { workflowSize: { width: dimensions[0].inputs.width, height: dimensions[0].inputs.height } }
      : {}),
    outputIds: output ? [output.id] : [],
    supportsNegative: !output || output.tokens.has('negative'),
    supportsSeed: !output || output.tokens.has('seed'),
  }
}
export function portraitWorkflow(config, prompt, seed) {
  const custom = graph(config.workflow)
  if (custom) {
    const substitutions = { prompt, negative: config.negative, seed: String(seed) }
    // Replace template tokens once; author text is literal, including $ and {{...}}.
    const replace = (value) =>
      typeof value === 'string'
        ? value.replace(/\{\{(prompt|negative|seed)\}\}/g, (_, key) => substitutions[key])
        : Array.isArray(value)
          ? value.map(replace)
          : value && typeof value === 'object'
            ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replace(v)]))
            : value
    const result = Object.fromEntries(
      Object.entries(custom).map(([id, node]) => [id, { ...node, inputs: replace(node.inputs) }]),
    )
    // The sampler expects a number; preserve numeric seed substitution.
    for (const [id, node] of Object.entries(result))
      for (const [key, value] of Object.entries(custom[id].inputs))
        if (value === '{{seed}}') node.inputs[key] = seed
    return result
  }
  if (!config.checkpoint) throw Error('请先在设置屏选择 Checkpoint，或配置自定义 API 工作流')
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: config.checkpoint } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['1', 1] } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: config.negative, clip: ['1', 1] } },
    4: {
      class_type: 'EmptyLatentImage',
      inputs: { width: config.width, height: config.height, batch_size: 1 },
    },
    5: {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['2', 0],
        negative: ['3', 0],
        latent_image: ['4', 0],
        seed,
        steps: config.steps,
        cfg: config.cfg,
        sampler_name: 'euler',
        scheduler: 'normal',
        denoise: 1,
      },
    },
    6: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    7: { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'novel-workshop/portrait' } },
  }
}
/** Machine preferences, durable project images, and bounded host-owned jobs. */
export function createPortraitService({
  home,
  acquireActivity = () => () => {},
  onError = () => {},
  backend = (url, signal) => new PortraitComfyClient(url, signal),
}) {
  const jobs = new Map()
  function configPath() {
    const base = join(home, 'novel-workshop')
    ensureSafeRoot(base)
    return join(base, 'comfyui.json')
  }
  function config() {
    const path = configPath()
    return existsSync(path) ? { ...defaults(), ...JSON.parse(readFileSync(path, 'utf8')) } : defaults()
  }
  function saveConfig(input) {
    const previous = config(),
      raw = input.config
    if (!raw || input.expectedRevision !== previous.revision) throw Error('ComfyUI 配置已变化，请重新加载')
    const next = {
      ...defaults(),
      revision: previous.revision + 1,
      url: localURL(raw.url),
      checkpoint: String(raw.checkpoint ?? '').slice(0, 512),
      negative: String(raw.negative ?? '').slice(0, 8000),
      workflow: String(raw.workflow ?? ''),
      promptStyle: raw.promptStyle ?? 'auto',
    }
    for (const [key, min, max] of [
      ['width', 256, 2048],
      ['height', 256, 2048],
      ['steps', 1, 100],
      ['cfg', 1, 30],
    ]) {
      const value = Number(raw[key])
      if (
        !Number.isFinite(value) ||
        value < min ||
        value > max ||
        (key !== 'cfg' && !Number.isInteger(value)) ||
        (['width', 'height'].includes(key) && value % 8)
      )
        throw Error(
          key === 'cfg'
            ? 'CFG 应在 1–30 之间'
            : key === 'steps'
              ? '采样步数应为 1–100 的整数'
              : '图片宽高应为 256–2048 内 8 的倍数',
        )
      next[key] = value
    }
    if (!['auto', 'compact', 'natural', 'tags'].includes(next.promptStyle))
      throw Error('请选择有效的立绘提示词格式')
    const features = capabilities(next.workflow, next.promptStyle)
    atomicWriteJson(configPath(), next)
    return { ok: true, config: { ...next, ...features } }
  }
  const records = (root) => {
    const file = createWorkflowStore(root).path(indexPath)
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  }
  const summary = (job) =>
    job
      ? { id: job.id, cardId: job.cardId, state: job.state, reason: job.reason, startedAt: job.startedAt }
      : null
  function read(root, input = {}) {
    if (input.comfy) {
      const settings = config()
      // Older graphs with a placeholder only in metadata need to remain editable.
      try {
        return { ok: true, config: { ...settings, ...capabilities(settings.workflow, settings.promptStyle) } }
      } catch {
        return { ok: true, config: { ...settings, supportsNegative: false, supportsSeed: false } }
      }
    }
    const saved = records(root)
    if (!input.portraitCardId)
      return Object.fromEntries(
        Object.entries(saved).map(([id, item]) => [
          id,
          {
            id: item.id,
            createdAt: item.createdAt,
            sourceCardId: item.sourceCardId,
            characterId: item.characterId,
            volume: item.volume,
            appearanceHash: item.appearanceHash,
          },
        ]),
      )
    const card = createWorkflowStore(root).getCard(input.portraitCardId)
    if (card?.type !== 'character') throw Error('角色不存在')
    const attached = Object.hasOwn(saved, card.id) ? saved[card.id] : null
    const record = attached?.characterId && attached.characterId !== card.characterId ? null : attached
    if (input.imageOnly && record?.id !== input.imageId) return { ok: true, image: null }
    const latest = [...jobs.values()].filter((j) => j.root === root && j.cardId === card.id).at(-1)
    if (record && !/^[a-f0-9-]{36}$/.test(record.id)) throw Error('立绘记录无效')
    const file = record
      ? createWorkflowStore(root).path(`.novel-workshop/workflow-v2/portraits/${record.id}.png`)
      : null
    const available = file && existsSync(file) && statSync(file).size <= MAX_PORTRAIT_BYTES
    const image =
      available && input.portraitVersion !== record.id
        ? 'data:image/png;base64,' + readFileSync(file).toString('base64')
        : null
    if (input.imageOnly) return { ok: true, image }
    return {
      ok: true,
      portrait: record
        ? {
            ...record,
            image,
            missing: !available,
            appearanceChanged:
              !!record.appearanceHash &&
              record.appearanceHash !== characterHash(card.character?.state?.appearance),
          }
        : null,
      portraitJob: latest
        ? { ...summary(latest), ...(latest.state === 'running' ? latest.inputs : {}) }
        : null,
    }
  }
  async function test(input) {
    const result = await backend(localURL(input.url), null).apiRequest('/object_info/CheckpointLoaderSimple')
    const checkpoints = result?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0]
    if (!Array.isArray(checkpoints) || checkpoints.some((name) => typeof name !== 'string'))
      throw Error('服务没有返回有效的 ComfyUI 模型列表，请检查地址')
    return { ok: true, checkpoints }
  }
  function start(root, input) {
    const store = createWorkflowStore(root),
      card = store.getCard(input.cardId),
      settings = config()
    if (card?.type !== 'character' || card.missing || card.version !== input.expectedVersion)
      throw Error('请先保存角色卡，再生成立绘')
    if ([...jobs.values()].some((j) => j.root === root && j.state === 'running'))
      throw Error('本作品已有立绘生成任务，请等待或停止等待')
    const prompt = String(input.prompt ?? '').trim()
    if (!prompt || prompt.length > 12000) throw Error('立绘提示词需要 1–12000 个字符')
    const { supportsNegative, supportsSeed, outputIds } = capabilities(settings.workflow)
    if (input.negative !== undefined) {
      if (typeof input.negative !== 'string' || input.negative.length > 8000)
        throw Error('负向提示词最多 8000 个字符')
      if (!supportsNegative && input.negative !== settings.negative)
        throw Error('自定义 API 工作流的负向节点须使用 {{negative}}，才能应用本角色负向提示词')
      settings.negative = input.negative
    }
    const seed = input.seed ?? Math.floor(Math.random() * 2 ** 48)
    if (!Number.isSafeInteger(seed) || seed < 0 || (!supportsSeed && input.seed != null))
      throw Error('立绘种子无效，请使用非负安全整数或留空')
    const workflow = portraitWorkflow(settings, prompt, seed)
    const controller = new AbortController(),
      release = acquireActivity(root)
    const job = {
      id: randomUUID(),
      root,
      cardId: card.id,
      state: 'running',
      reason: '',
      startedAt: new Date().toISOString(),
      controller,
      inputs: { prompt, negative: settings.negative, fixedSeed: input.seed },
    }
    for (const [id, prior] of jobs) if (jobs.size >= 32 && prior.state !== 'running') jobs.delete(id)
    if (jobs.size >= 32) {
      release()
      throw Error('立绘任务过多，请稍后重试')
    }
    jobs.set(job.id, job)
    void (async () => {
      try {
        const bytes = await backend(localURL(settings.url), controller.signal).render(workflow, {
          deadlineSeconds: 600,
          outputIds,
        })
        if (controller.signal.aborted) return
        const size = portraitSize(bytes)
        const current = store.getCard(card.id)
        if (
          !current ||
          current.missing ||
          current.characterId !== card.characterId ||
          current.version !== card.version
        )
          throw Error('生成期间角色卡已修改，请重新生成；旧立绘已保留')
        const saved = records(root),
          record = {
            id: job.id,
            createdAt: new Date().toISOString(),
            prompt,
            negative: supportsNegative ? settings.negative : '',
            seed: supportsSeed ? seed : null,
            ...size,
            model: settings.workflow ? '自定义工作流' : settings.checkpoint,
            cardVersion: card.version,
            characterId: card.characterId,
            volume: card.volume,
            appearanceHash: card.character ? characterHash(card.character.state.appearance) : null,
          }
        atomicWriteBytes(store.path(`.novel-workshop/workflow-v2/portraits/${job.id}.png`, 'write'), bytes)
        Object.defineProperty(saved, card.id, {
          value: record,
          enumerable: true,
          configurable: true,
          writable: true,
        })
        atomicWriteJson(store.path(indexPath, 'write'), saved)
        job.state = 'completed'
      } catch (error) {
        if (!controller.signal.aborted) {
          job.state = 'failed'
          job.reason = String(error.message ?? error)
          try {
            onError(root, error, { operation: '角色立绘', id: `portrait:${job.id}` })
          } catch {}
        }
      } finally {
        delete job.inputs
        release()
      }
    })()
    return { ok: true, portraitJob: summary(job) }
  }
  function stop(root, input) {
    const job = jobs.get(input.portraitJobId)
    if (!job || job.root !== root) throw Error('立绘任务不存在')
    if (job.state === 'running') {
      job.state = 'stopped'
      job.reason = '已停止等待，本机 ComfyUI 队列可能仍在运行'
      job.controller.abort()
    }
    return { ok: true, portraitJob: summary(job) }
  }
  function inherit(root, input) {
    const store = createWorkflowStore(root),
      card = store.getCard(input.cardId),
      from = store.getCard(input.fromCardId)
    if (
      !card?.character ||
      !from?.character ||
      card.characterId !== from.characterId ||
      card.version !== input.expectedVersion ||
      from.version !== input.expectedSourceVersion
    )
      throw Error('沿用立绘的角色或版本无效')
    if (characterHash(card.character.state.appearance) !== characterHash(from.character.state.appearance))
      throw Error('两卷外貌不同，请生成本卷立绘')
    const saved = records(root),
      source = saved[from.id]
    if (!source || !existsSync(store.path(`.novel-workshop/workflow-v2/portraits/${source.id}.png`)))
      throw Error('来源立绘不存在')
    if (
      source.appearanceHash
        ? source.appearanceHash !== characterHash(from.character.state.appearance)
        : source.cardVersion !== from.version
    )
      throw Error('来源图片外貌依据已变化，请重新生成')
    saved[card.id] = {
      ...source,
      sourceCardId: from.id,
      cardVersion: card.version,
      characterId: card.characterId,
      volume: card.volume,
      appearanceHash: characterHash(card.character.state.appearance),
    }
    atomicWriteJson(store.path(indexPath, 'write'), saved)
    return { ok: true, portrait: { id: source.id, sourceCardId: from.id } }
  }
  return {
    read,
    jobs: (root) => [...jobs.values()].filter((job) => job.root === root).map(summary),
    write(root, input) {
      if (input.action === 'comfy-save') return saveConfig(input)
      if (input.action === 'comfy-test') return test(input)
      if (input.action === 'portrait-start') return start(root, input)
      if (input.action === 'portrait-stop') return stop(root, input)
      if (input.action === 'portrait-inherit') return inherit(root, input)
      throw Error('未知立绘操作')
    },
    dispose() {
      for (const job of jobs.values())
        if (job.state === 'running') {
          job.state = 'interrupted'
          job.controller.abort()
        }
    },
  }
}
