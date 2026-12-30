import {t} from '../../../shared/language.mjs'
import React, { useState } from 'react'
import { UserRound, ScrollText, BookOpen, Users, NotebookPen, Layers, Eye, Save, Feather } from 'lucide-react'
import { Button, useModalEditor } from './Controls'
import { MarkdownContent } from './Markdown'
import { CardImage } from './CharacterPortraitCard'

const sections = [
  {
    id: 'profile',
    label: '基本资料',
    icon: UserRound,
    fields: ['aliases', 'identity', 'appearance', 'personality', 'motivation'],
  },
  {
    id: 'history',
    label: '经历与现状',
    icon: ScrollText,
    fields: ['currentCondition', 'pastEvents', 'knowledge'],
  },
  { id: 'assets', label: '能力与资源', icon: Layers, fields: ['abilities', 'resources'] },
  { id: 'relations', label: '人物关系', icon: Users, fields: [] },
  { id: 'extra', label: '补充资料', icon: BookOpen, fields: [] },
  { id: 'author', label: '作者笔记', icon: Feather, fields: [] },
]
const labels: Record<string, string> = {
  identity: '身份与职责',
  appearance: '外貌与辨识特征',
  personality: '性格与行为',
  motivation: '动机与目标',
  currentCondition: '当前处境',
  pastEvents: '已确认经历',
  aliases: '别名',
  abilities: '能力',
  resources: '资源',
  knowledge: '已知信息',
}
const arrays = ['aliases', 'abilities', 'resources', 'knowledge']
const cleanLines = (lines: string[]) => lines.map((s) => s.trim()).filter(Boolean)
function DetailRow({
  label,
  text,
  editing,
  onChange,
  list = false,
  rows = 3,
}: {
  label: string
  text: string
  editing: boolean
  onChange: (text: string) => void
  list?: boolean
  rows?: number
}) {
  const items = list ? cleanLines(text.split('\n')) : []
  return (
    <section className="detail-row" aria-label={label}>
      <h4>
        {t(label)}
        {list && editing && <small>{t("每行一项")}</small>}
      </h4>
      {editing ? (
        <textarea
          aria-label={label}
          rows={rows}
          value={text}
          onChange={(e) => onChange(e.target.value)}
          spellCheck={false}
        />
      ) : text.trim() ? (
        <MarkdownContent text={list ? items.map((item) => '- ' + item).join('\n') : text} />
      ) : (
        <span className="detail-blank">{t("未填写")}</span>
      )}
    </section>
  )
}

export function CharacterDetails({ card, projectId, snapshot, onClose, onSave }: any) {
  const [value, setValue] = useState(card),
    [active, setActive] = useState('profile'),
    [editing, setEditing] = useState(false),
    [saving, setSaving] = useState(false)
  const character = value.character,
    state = character.state,
    notes = character.authorNotes ?? {}
  const extra = Object.entries(state.customFields ?? {}),
    relationships = state.relationships ?? []
  const candidate = !!card.__candidate
  const portrait = !candidate && snapshot.portraits?.[card.id]
  const imageId =
    portrait && (!portrait.characterId || portrait.characterId === card.characterId) && portrait.id
  const dirty =
    value !== card &&
    (value.title !== card.title ||
      character.plan !== card.character.plan ||
      JSON.stringify(notes) !== JSON.stringify(card.character.authorNotes ?? {}) ||
      JSON.stringify(state) !== JSON.stringify(card.character.state))
  const close = useModalEditor(dirty, saving, onClose)
  const group = sections.find((s) => s.id === active)!
  const update = (patch: any) => setValue({ ...value, character: { ...character, ...patch } })
  const updateState = (patch: any) => update({ state: { ...state, ...patch } })
  async function save() {
    if (!dirty || saving || !value.title.trim()) return
    const next = { ...state, name: value.title.trim() }
    for (const key of arrays)
      if (next[key] !== card.character.state[key] && Array.isArray(next[key]))
        next[key] = cleanLines(next[key])
    setSaving(true)
    try {
      await onSave({
        ...value,
        title: next.name,
        expectedVersion: card.version,
        character: { ...character, state: next },
      })
    } finally {
      setSaving(false)
    }
  }
  return (
    <>
      <div className="detail-layout">
        <aside>
          {imageId && (
            <div className="detail-portrait">
              <CardImage
                key={imageId}
                projectId={projectId}
                cardId={card.id}
                imageId={imageId}
                title={card.title}
              />
            </div>
          )}
          <nav aria-label={t("角色资料分类")}>
            {sections.map(({ id, label, icon: Icon }) => {
              if (id === 'extra' && !extra.length && !candidate) return null
              return (
                <button type="button" key={id} aria-pressed={active === id} onClick={() => setActive(id)}>
                  <Icon size={16} />
                  {t(label)}
                  {id === 'relations' && relationships.length > 0 && <small>{relationships.length}</small>}
                </button>
              )
            })}
          </nav>
        </aside>
        <div className="detail-main">
          <div className="detail-tools">
            <h3>{group.label}</h3>
            <div className="markdown-mode" role="group" aria-label={t("角色资料显示方式")}>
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
          <fieldset key={active} disabled={saving} className="detail-scroll">
            {active === 'profile' && editing && (
              <label className="detail-row">
                <h4>{t("卡片名称")}</h4>
                <input
                  aria-label={t("卡片名称")}
                  value={value.title}
                  onChange={(e) =>
                    setValue({
                      ...value,
                      title: e.target.value,
                      character: { ...character, state: { ...state, name: e.target.value } },
                    })
                  }
                />
              </label>
            )}
            {group.fields.map((key) => {
              const list = arrays.includes(key)
              return (
                <DetailRow
                  key={key}
                  label={labels[key]}
                  list={list}
                  editing={editing}
                  rows={key === 'pastEvents' ? 8 : key === 'aliases' ? 2 : 3}
                  text={list ? (state[key] ?? []).join('\n') : (state[key] ?? '')}
                  onChange={(text) => updateState({ [key]: list ? text.split('\n') : text })}
                />
              )
            })}
            {active === 'relations' &&
              (relationships.length ? (
                relationships.map((r: any, i: number) => {
                  const linked =
                    r.targetCharacterId &&
                    snapshot.cards.find(
                      (c: any) =>
                        c.type === 'character' &&
                        c.characterId === r.targetCharacterId &&
                        c.volume === card.volume,
                    )
                  return (
                    <DetailRow
                      key={i}
                      editing={editing}
                      label={linked?.title || t('关系 ') + (i + 1)}
                      text={r.description ?? ''}
                      onChange={(description) =>
                        updateState({
                          relationships: relationships.map((item: any, j: number) =>
                            i === j ? { ...item, description } : item,
                          ),
                        })
                      }
                    />
                  )
                })
              ) : (
                <div className="gentle-empty">
                  <Users size={22} />
                  {t("暂无人物关系")}
                </div>
              ))}
            {active === 'extra' && (
              <>
                {extra.map(([key, content]) => (
                  <DetailRow
                    key={key}
                    label={key}
                    text={String(content)}
                    editing={editing}
                    onChange={(text) => updateState({ customFields: { ...state.customFields, [key]: text } })}
                  />
                ))}
                {candidate && value.content && (
                  <details className="detail-original">
                    <summary>{t("候选原文")}</summary>
                    <MarkdownContent text={value.content} />
                  </details>
                )}
              </>
            )}
            {active === 'author' && (
              <>
                <DetailRow
                  label={t("后续计划（未发生）")}
                  editing={editing}
                  rows={5}
                  text={character.plan ?? ''}
                  onChange={(plan) => update({ plan })}
                />
                {['notes', 'secrets'].map((key) => (
                  <DetailRow
                    key={key}
                    label={key === 'notes' ? t("作者备注") : t("作者掌握的秘密")}
                    editing={editing}
                    rows={4}
                    text={notes[key] ?? ''}
                    onChange={(text) => update({ authorNotes: { ...notes, [key]: text } })}
                  />
                ))}
              </>
            )}
          </fieldset>
        </div>
      </div>
      <footer className="modal-actions">
        <span className="badge">{candidate ? t("待采纳") : t("已保存角色")}</span>
        <span className="detail-status">
          {!value.title.trim()
            ? t("请在基本资料中填写卡片名称")
            : candidate
              ? t("保存修改不会自动采纳。")
              : dirty
                ? t("修改尚未保存")
                : ''}
        </span>
        <Button disabled={saving} onClick={close}>
          {t("取消")}
        </Button>
        <Button variant="primary" disabled={!dirty || saving || !value.title.trim()} onClick={save}>
          <Save size={15} />
          {t("保存设定")}
        </Button>
      </footer>
    </>
  )
}
