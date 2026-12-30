import {t} from '../../../shared/language.mjs'
import React, { memo, useId, useState } from 'react'
import { Eye, NotebookPen } from 'lucide-react'

const MarkdownRenderer = React.lazy(() => import('./MarkdownRenderer'))
export const MarkdownContent = memo(function MarkdownContent({
  text,
  className = '',
}: {
  text?: string
  className?: string
}) {
  return (
    <div className={`markdown-content ${className}`}>
      <React.Suspense fallback={null}>
        <MarkdownRenderer text={text || '暂无内容。'} />
      </React.Suspense>
    </div>
  )
})

/** Reading is the default. Switching modes never rewrites Markdown or loses edits. */
export function MarkdownField({
  label,
  value,
  previewValue,
  onChange,
  rows = 12,
}: {
  label: string
  value?: string
  previewValue?: string
  onChange: (value: string) => void
  rows?: number
}) {
  const [editing, setEditing] = useState(false),
    id = useId()
  return (
    <section className="markdown-field" aria-labelledby={id}>
      <div className="markdown-field-heading">
        <span id={id}>{t(label)}</span>
        <div className="markdown-mode" role="group" aria-label={t("{0}显示方式", label)}>
          <button type="button" aria-pressed={!editing} onClick={() => setEditing(false)}>
            <Eye size={14} />
            {t("预览")}
          </button>
          <button type="button" aria-pressed={editing} onClick={() => setEditing(true)}>
            <NotebookPen size={14} />
            {t("编辑")}
          </button>
        </div>
      </div>
      {editing ? (
        <textarea
          aria-label={label}
          className="markdown-source"
          rows={rows}
          value={value ?? ''}
          onChange={(e) => onChange(e.target.value)}
          spellCheck={false}
        />
      ) : (
        <div className="markdown-preview">
          <MarkdownContent text={previewValue ?? value} />
        </div>
      )}
    </section>
  )
}
