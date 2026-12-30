import {t} from '../../../shared/language.mjs'
import { chapterName } from './workspace-labels'
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Bookmark, ShieldCheck } from 'lucide-react'
import { api, request } from './api'

// Own the fast display updates here so the workspace/catalogue do not rerender
// for every preview frame. Formal source loading remains in ProseRoom.
export function LiveProseEditor({
  projectId,
  volume,
  number,
  job,
  chapter,
  activeChapter,
  title,
  text,
  dirty,
  loading,
  target,
  sourceVersion,
  recordVersion,
  onChange,
}: any) {
  const [progress, setProgress] = useState<any>(null),
    [following, setFollowing] = useState(true)
  const editor = useRef<HTMLTextAreaElement>(null),
    follow = useRef(true)
  const key = `${projectId}:${volume}:${number}:${job?.id ?? ''}`
  const current = useRef(key)
  current.current = key
  const matched =
    job?.volume === volume &&
    chapter &&
    !chapter.adopted &&
    (sourceVersion ?? null) === (chapter.targetVersion ?? null) &&
    (recordVersion ?? null) === (chapter.targetVersion ?? null)
  const pending = !!(matched && job.state === 'running' && !dirty)
  const live = pending && activeChapter === number
  useEffect(() => {
    let active = true,
      sequence = -1
    setProgress(null)
    follow.current = true
    setFollowing(true)
    if (!live || !job?.id) return
    const accept = (value: any) => {
      if (
        !active ||
        current.current !== key ||
        !value ||
        value.jobId !== job.id ||
        value.volume !== volume ||
        value.number !== number ||
        value.sequence <= sequence
      )
        return
      sequence = value.sequence
      setProgress(value)
    }
    const unsubscribe = api.onEvent((event) => {
      if (event.type === 'prose-progress' && event.projectId === projectId) accept(event.data)
    })
    request('prose-progress.read', { projectId, jobId: job.id, volume, number })
      .then(accept)
      .catch(() => {})
    return () => {
      active = false
      unsubscribe()
    }
  }, [key, live])
  const preview =
    live && progress?.jobId === job?.id && progress?.number === number && progress?.volume === volume
  // Until a stream starts, preserve the old text for inspection. Once it starts,
  // an empty preview deliberately clears the old formal text for a rewrite.
  const display = preview ? progress.text : live && chapter.generated ? chapter.text : text
  const validating =
    live &&
    (progress?.stage === 'validating' ||
      progress?.stage === 'validated' ||
      String(chapter.executionState).startsWith('validation-'))
  useLayoutEffect(() => {
    if (live && follow.current && editor.current) editor.current.scrollTop = editor.current.scrollHeight
  }, [display, live])
  const name = chapterName(title, number)
  const characters = Array.from(String(display ?? '').replace(/\s/gu, '')).length
  return (
    <>
      <div className="editor-page">
        <span className="eyebrow">CHAPTER {String(number).padStart(2, '0')}</span>
        <h2>
          {t("第{0}章", number)}
          {name ? (
            <span className="chapter-name" title={name}>
              {name}
            </span>
          ) : (
            <span className="editor-flourish">✧</span>
          )}
        </h2>
        {live && (
          <div className="prose-live-status" role="status">
            <span className="status-dot" />
            {preview && progress.active && progress.reasoning
              ? validating ? t("正在校验 · 模型思考中") : t("模型思考中 · 等待正文")
              : validating
              ? t("正在校验 · 当前正文预览")
              : preview && display
                ? t("正在生成 · 新稿实时预览")
                : preview && progress.active && progress.reconnect
                  ? t("第 {0} 次重连 · 等待正文", progress.reconnect)
                  : t("正在准备新稿…")}
            <small>{t("完成后自动采纳")}</small>
          </div>
        )}
        <textarea
          ref={editor}
          aria-label={t("章节正文")}
          className="prose-editor"
          disabled={loading && !live}
          readOnly={pending}
          value={display ?? ''}
          onChange={(e) => onChange(e.target.value)}
          onScroll={() => {
            const el = editor.current
            if (!live || !el) return
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
            setFollowing(follow.current)
          }}
          placeholder={
            live
              ? t("等待模型返回正文…")
              : t("故事，从落下的第一个字开始。\n\n你可以在这里写作，也可以将这一页交给龙娘。")
          }
          spellCheck={false}
        />
        {live && !following && (
          <button
            className="prose-follow-button"
            onClick={() => {
              follow.current = true
              setFollowing(true)
              if (editor.current) editor.current.scrollTop = editor.current.scrollHeight
            }}
          >
            {t("跟随最新内容 ↓")}
          </button>
        )}
      </div>
      <div className="editor-footer">
        <span>
          {characters.toLocaleString('zh-CN')} {t("字")}{' '}
          {typeof target === 'number' && (
            <>
              {' '}
              <span className="subtle-dot">·</span> {t("目标")} {target.toLocaleString()} {t("字")}
            </>
          )}
        </span>
        <span>
          {live ? (
            <>
              <Bookmark size={13} />
              {t("新稿预览")}
            </>
          ) : (
            <>
              <ShieldCheck size={13} />
              {pending ? (display ? t("等待创作 · 当前显示原稿") : t("等待创作")) : t("标点计入，空白不计")}
            </>
          )}
        </span>
      </div>
    </>
  )
}
