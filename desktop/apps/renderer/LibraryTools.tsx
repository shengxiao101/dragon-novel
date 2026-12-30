import {t} from '../../../shared/language.mjs'
import React from 'react'
import { Search, X } from 'lucide-react'

export function QuickFind({
  label,
  value,
  onChange,
}: {
  label: string
  value: string
  onChange: (value: string) => void
}) {
  return (
    <div className="quick-find">
      <Search size={15} />
      <input
        type="text"
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value) {
            e.preventDefault()
            onChange('')
          }
        }}
      />
      {value && (
        <button aria-label={t("清空搜索")} onClick={() => onChange('')}>
          <X size={14} />
        </button>
      )}
    </div>
  )
}

export const matches = (query: string, ...fields: unknown[]) => {
  const q = query.trim().toLowerCase()
  return (
    !q ||
    fields.some((value) =>
      String(value ?? '')
        .toLowerCase()
        .includes(q),
    )
  )
}
