import {t} from '../../../shared/language.mjs'
import React, { memo, useEffect, useRef, useState } from 'react'
import { BookOpen, Feather } from 'lucide-react'
import { QuickFind, matches } from './LibraryTools'
import { short, chapterName } from './workspace-labels'

export const ChapterTree = memo(function ChapterTree({
  size,
  number,
  entries,
  titles,
  active,
  failed,
  onSelect,
}: {
  size: number
  number: number
  entries: Map<number, { characters: number; buffer?: boolean; adopted?: boolean }>
  titles?: string[]
  active?: number
  failed?: number
  onSelect: (n: number) => boolean
}) {
  const [search, setSearch] = useState('')
  const list = useRef<HTMLDivElement>(null)
  const exact = /^\d+$/.test(search.trim()) ? Number(search) : null
  const visible = Array.from({ length: size }, (_, i) => i + 1).filter((n) =>
    exact !== null ? n === exact : matches(search, '第' + n + '章', titles?.[n - 1]),
  )
  useEffect(() => {
    if (!search) list.current?.querySelector('.selected')?.scrollIntoView({ block: 'nearest' })
  }, [number, search])
  const select = (n: number) => {
    if (onSelect(n)) setSearch('')
  }
  return (
    <aside className="chapter-tree">
      <div className="chapter-tree-heading">
        <h3>
          <BookOpen size={16} />
          {t("章节目录")}
        </h3>
        <span>{size} {t("章")}</span>
      </div>
      <div
        className="chapter-find"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && visible.length === 1) select(visible[0])
        }}
      >
        <QuickFind label={t("章号或标题")} value={search} onChange={setSearch} />
      </div>
      <div ref={list} className="chapter-list">
        {!visible.length && <div className="list-empty">{t("没有匹配章节")}</div>}
        {visible.map((n) => {
          const entry = entries.get(n)
          const title = chapterName(titles?.[n - 1], n)
          const state =
            n === active
              ? 'working'
              : n === failed
                ? 'failed'
                : entry?.buffer || entry?.adopted === false
                  ? 'draft'
                  : entry
                    ? 'has-content'
                    : ''
          const caption =
            state === 'working'
              ? '正在创作'
              : state === 'failed'
                ? '需要处理'
                : entry
                  ? (state === 'draft' ? '草稿 · ' : '') + short(entry.characters) + ' 字'
                  : '等待落笔'
          return (
            <button
              key={n}
              title={title || undefined}
              aria-current={number === n ? 'page' : undefined}
              className={n === number ? 'selected' : ''}
              onClick={() => select(n)}
            >
              <span className={'chapter-status ' + state} />
              <span>
                {t("第 {0} 章", String(n).padStart(2, '0'))}{title && <strong>{title}</strong>}
                <small>{caption}</small>
              </span>
              {n === number && <Feather size={13} />}
            </button>
          )
        })}
      </div>
    </aside>
  )
})
