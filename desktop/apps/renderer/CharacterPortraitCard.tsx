import {t} from '../../../shared/language.mjs'
import React, { useEffect, useRef, useState } from 'react'
import { ImagePlus, ImageOff, LoaderCircle, Maximize2, ScanFace, Sparkles } from 'lucide-react'
import { request } from './api'

// Keep full-resolution images out of workspace events and the card grid.
const thumbnails = new Map<string, string>()
const queue = new Set<() => Promise<void>>()
let loading = 0
function drain() {
  while (queue.size && loading < 2) {
    const task = queue.values().next().value!
    queue.delete(task)
    loading++
    void task().finally(() => {
      loading--
      drain()
    })
  }
}

async function thumbnail(image: string) {
  const blob = await (await fetch(image)).blob()
  const bitmap = await createImageBitmap(blob)
  try {
    const scale = Math.min(1, 440 / bitmap.width, 520 / bitmap.height)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')!
    context.imageSmoothingQuality = 'high'
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/webp', 0.9)
  } finally {
    bitmap.close()
  }
}

export function CardImage({ projectId, cardId, imageId, title }: Record<string, string>) {
  const ref = useRef<HTMLSpanElement>(null)
  const key = JSON.stringify([projectId, cardId, imageId])
  const [src, setSrc] = useState(() => thumbnails.get(key))
  useEffect(() => {
    if (src !== undefined) return
    let active = true
    const load = async () => {
      try {
        const { image } = await request('portrait.image', { projectId, cardId, imageId })
        if (!active) return
        if (!image) {
          setSrc('')
          return
        }
        const preview = await thumbnail(image)
        if (thumbnails.size >= 64) thumbnails.delete(thumbnails.keys().next().value!)
        thumbnails.set(key, preview)
        if (active) setSrc(preview)
      } catch {
        if (active) setSrc('')
      }
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!active) return
        if (entry.isIntersecting) {
          observer.disconnect()
          queue.add(load)
          drain()
        }
      },
      { rootMargin: '180px' },
    )
    observer.observe(ref.current!)
    return () => {
      active = false
      observer.disconnect()
      queue.delete(load)
    }
  }, [key, src, projectId, cardId, imageId])
  return (
    <span className="portrait-thumbnail" ref={ref}>
      {src ? (
        <>
          <img className="portrait-wash" alt="" src={src} />
          <img className="portrait-subject" alt={title + t('的立绘')} src={src} />
          <Maximize2 className="portrait-zoom" size={23} />
        </>
      ) : src === '' ? (
        <span className="portrait-unavailable">
          <ImageOff size={22} />
          {t("图片不可用")}
        </span>
      ) : (
        <LoaderCircle className="spin" size={16} />
      )}
    </span>
  )
}

export function CharacterPortraitCard({ projectId, card, snapshot, onOpen, onPortrait }: any) {
  const running = snapshot.portraitJobs?.some((job: any) => job.cardId === card.id && job.state === 'running')
  const entry = snapshot.portraits?.[card.id]
  const imageId = entry?.characterId && entry.characterId !== card.characterId ? null : entry?.id
  return (
    <article
      className="character-portrait-card"
      data-card-kind="formal"
      data-card-id={card.id}
      data-card-title={card.title}
    >
      <button
        className="character-art-button"
        onClick={onPortrait}
        aria-label={imageId ? t('查看') + card.title + t('的立绘') : t('为') + card.title + t('绘制立绘')}
      >
        {imageId ? (
          <CardImage
            key={JSON.stringify([projectId, card.id, imageId])}
            projectId={projectId}
            cardId={card.id}
            imageId={imageId}
            title={card.title}
          />
        ) : (
          <span className="portrait-initial" aria-hidden="true">
            <Sparkles size={13} />
            {Array.from(String(card.title).trim())[0] || <ScanFace />}
          </span>
        )}
        {running && (
          <span className="portrait-busy">
            <LoaderCircle size={12} className="spin" />
            {t("生成中")}
          </span>
        )}
      </button>
      <div className="character-card-info">
        <button className="character-card-main" onClick={onOpen} title={t("查看或编辑角色档案")}>
          <h3>{card.title}</h3>
          <span className="card-excerpt">{card.excerpt?.replace(/\n+/g, '\n')}</span>
        </button>
        <button className="portrait-card-action" onClick={onPortrait}>
          <ImagePlus size={14} />
          {t("角色立绘")}
        </button>
      </div>
    </article>
  )
}
