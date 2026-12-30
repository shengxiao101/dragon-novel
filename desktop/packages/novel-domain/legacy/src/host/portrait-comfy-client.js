import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { crc32 } from 'node:zlib'

export const MAX_PORTRAIT_BYTES = 32 * 1024 * 1024

// Reject incomplete PNGs before committing a new version over the last good one.
export function portraitSize(bytes) {
  if (bytes.length > MAX_PORTRAIT_BYTES) throw Error('立绘超过 32 MiB')
  const invalid = () => {
    throw Error('ComfyUI 返回的 PNG 图片无效或不完整')
  }
  if (
    bytes.length < 57 ||
    bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('ascii', 12, 16) !== 'IHDR'
  )
    invalid()
  const width = bytes.readUInt32BE(16),
    height = bytes.readUInt32BE(20)
  if (!width || !height || width * height > 4096 * 4096 || Math.max(width, height) > 16384)
    throw Error('立绘尺寸无效或过大，请将总像素控制在 4096 × 4096 以内')
  let imageData = false
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const length = bytes.readUInt32BE(offset),
      end = offset + 8 + length
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end))
      invalid()
    const type = bytes.toString('ascii', offset + 4, offset + 8)
    if (type === 'IDAT' && length) imageData = true
    if (type === 'IEND' && !length && imageData) return { width, height }
    offset = end + 4
  }
  invalid()
}

async function readBytes(response, limit) {
  if(!response.body)throw Error('ComfyUI 返回了空响应')
  const chunks = []
  let size = 0
  for await (const part of response.body) {
    size += part.length
    if (size > limit) throw Error(limit === MAX_PORTRAIT_BYTES ? '立绘超过 32 MiB' : 'ComfyUI 响应过大')
    chunks.push(part)
  }
  return Buffer.concat(chunks, size)
}

function outputImage(entry, workflow, outputIds) {
  const failure = entry.status?.messages?.find((m) =>
    ['execution_error', 'execution_interrupted'].includes(m?.[0]),
  )
  if (failure || entry.status?.status_str === 'error') {
    const reason = failure?.[0] === 'execution_interrupted' ? '任务已中断' : failure?.[1]?.exception_message
    throw Error('ComfyUI 执行失败，' + String(reason || '请检查工作流节点').slice(0, 240))
  }
  const outputs = Object.entries(entry.outputs ?? {})
  // PreviewImage may be first in history. Only accept final output files.
  const saved = outputIds?.length
    ? outputIds.map((id) => [id, entry.outputs?.[id]])
    : outputs.filter(([id]) => workflow[id]?.class_type === 'SaveImage')
  for (const [, node] of saved.length ? saved : outputs.filter(([id]) => !workflow[id])) {
    const image = node?.images?.find((img) => img?.filename && (img.type ?? 'output') === 'output')
    if (image) return image
  }
  throw Error('未收到正式立绘，请检查 SaveImage 节点')
}

export class PortraitComfyClient {
  constructor(url, signal) {
    this.url = url
    this.signal = signal ?? new AbortController().signal
  }
  async apiRequest(path, body, image = false) {
    // Only reads are safe to repeat. Retrying POST could enqueue a second render.
    for (let attempt = 0; ; attempt++) {
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(15000)])
      try {
        const response = await fetch(this.url + path, {
          signal,
          redirect: 'error',
          ...(body
            ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
            : {}),
        })
        if (!response.ok) {
          const detail = body
            ? await readBytes(response, 65536).then((b) => {
                try {
                  const e = JSON.parse(b.toString()).error
                  return String(e?.message || e || '').slice(0, 160)
                } catch {
                  return ''
                }
              }).catch(()=>'')
            : ''
          if (!body) await response.body?.cancel()
          throw Object.assign(Error('ComfyUI HTTP ' + response.status + (detail ? ' · ' + detail : '')), {
            status: response.status,
          })
        }
        const bytes = await readBytes(response, image ? MAX_PORTRAIT_BYTES : 8 * 1024 * 1024)
        if (image) return bytes
        try {
          const value=JSON.parse(bytes.toString())
          if(!value||typeof value!=='object'||Array.isArray(value))throw Error('无效响应')
          return value
        } catch {
          throw Error('ComfyUI 返回格式异常，请检查地址')
        }
      } catch (error) {
        this.signal.throwIfAborted()
        const transport = error.name === 'TimeoutError' || error instanceof TypeError
        if (!body && attempt < 2 && (transport || [408, 429, 502, 503, 504].includes(error.status))) {
          await delay(400 * (attempt + 1), undefined, { signal: this.signal })
          continue
        }
        if (transport) throw Error('无法连接本机 ComfyUI，请检查服务和端口')
        throw error
      }
    }
  }
  async render(workflow, { deadlineSeconds, outputIds }) {
    const submitted = await this.apiRequest('/prompt', { prompt: workflow, client_id: randomUUID() })
    const id = submitted?.prompt_id
    if (typeof id !== 'string' || !/^[\w-]+$/.test(id)) throw Error('ComfyUI 未接受工作流，请检查节点配置')
    const deadline = AbortSignal.timeout(deadlineSeconds * 1000)
    const reader = new PortraitComfyClient(this.url, AbortSignal.any([this.signal, deadline]))
    try {
      for (;;) {
        const history = await reader.apiRequest('/history/' + id)
        if (Object.hasOwn(history, id)) {
          if(!history[id]||typeof history[id]!=='object'||Array.isArray(history[id]))throw Error('ComfyUI 历史记录格式异常')
          const { filename, subfolder = '' } = outputImage(history[id], workflow, outputIds)
          return await reader.apiRequest(
            '/view?' + new URLSearchParams({ filename, subfolder, type: 'output' }),
            null,
            true,
          )
        }
        await delay(900, undefined, { signal: reader.signal })
      }
    } catch (error) {
      if (deadline.aborted) throw Error('等待 ComfyUI 超时，请检查本机队列')
      throw error
    }
  }
}
