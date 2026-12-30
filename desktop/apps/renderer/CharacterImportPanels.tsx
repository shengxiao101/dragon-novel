import {t} from '../../../shared/language.mjs'
import React, { useState } from 'react'
import {
  BookOpen,
  FileText,
  FileUp,
  Feather,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Upload,
  UserRound,
  Check,
} from 'lucide-react'
import { MarkdownContent } from './Markdown'
import { Select } from './Select'
import { numberDraft } from './number-input'

export function Button({ children, primary = false, ...props }: any) {
  return (
    <button type="button" className={`button ${primary ? 'primary' : 'secondary'}`} {...props}>
      {children}
    </button>
  )
}

export function SourcePicker({ sources, review, sourceId, chooseFile, onPick, busy }: any) {
  const [filter, setFilter] = useState('')
  const filtered = sources.filter((s: any) =>
    [s.characterName, ...s.aliases].join(' ').toLowerCase().includes(filter.trim().toLowerCase()),
  )
  return (
    <aside className="ci-rail">
      <Button disabled={busy} onClick={chooseFile} aria-label={t("选择 JSON / PNG 角色卡")}>
        <Upload size={15} />
        {t("选择角色卡")}
      </Button>
      {review && (
        <div className="ci-source active">
          <FileText size={16} />
          <span>
            <strong>{review.sourcePreview.name || review.summary.name}</strong>
            <small>{t("待保存")}</small>
          </span>
        </div>
      )}
      <div className="ci-caption">
        {t("已保存来源")} <span>{sources.length}</span>
      </div>
      {sources.length > 6 && (
        <label className="ci-search">
          <Search size={14} />
          <input
            aria-label={t("搜索角色来源")}
            placeholder={t("搜索姓名或文件")}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </label>
      )}
      <div className="ci-scroll">
        {filtered.map((s: any) => (
          <button
            key={s.sourceId}
            title={s.aliases.join(' / ')}
            className={`ci-source ${!review && sourceId === s.sourceId ? 'active' : ''}`}
            disabled={busy}
            onClick={() => onPick(s.sourceId)}
          >
            <span className="ci-initial">{Array.from(String(s.characterName || '？'))[0]}</span>
            <span>
              <strong>{s.characterName || t("未命名角色")}</strong>
              <small>{s.name}</small>
            </span>
          </button>
        ))}
        {!filtered.length && <p className="hint">{filter ? t("没有匹配的来源") : t("保存后可在本作各卷复用")}</p>}
      </div>
    </aside>
  )
}

export function SourcePreview({ review, source, includeBook, setIncludeBook, busy, chooseFile }: any) {
  const data = review ?? source,
    card = data?.sourcePreview
  if (!card)
    return (
      <button
        type="button"
        className="ci-upload"
        onClick={chooseFile}
        disabled={busy}
        aria-label={t("选择 JSON / PNG 角色卡")}
      >
        <span>
          <FileUp size={32} strokeWidth={1.45} />
        </span>
        <strong>{t("选择一张角色卡")}</strong>
        <small>{t("JSON 或含角色资料的 PNG · 支持 V1 / V2 / V3")}</small>
        <span className="button primary">
          <Upload size={15} />
          {t("选择文件")}
        </span>
      </button>
    )
  const file = review?.summary.name ?? source.name
  const sections = [
    ['description', '人物描述'],
    ['personality', '性格'],
    ['scenario', '场景与背景'],
    ['firstMessage', '开场白'],
    ['example', '对话示例'],
    ['creatorNotes', '作者说明'],
  ]
  return (
    <div className="ci-preview">
      <div className="ci-profile">
        {review?.art ? (
          <img src={review.art} alt={t("角色卡原图")} />
        ) : (
          <span className="ci-symbol">
            <UserRound size={24} />
          </span>
        )}
        <div>
          <h3>{card.name || t("未命名角色")}</h3>
          <small>{file}</small>
        </div>
        {review?.existingSourceId && <span className="badge">{t("已收录 · 复用来源")}</span>}
      </div>
      {review?.summary.hasEmbeddedWorldbook && (review.summary.worldbookEntries > 0 || !!review.summary.worldbookError) &&
        (review.summary.worldbookError ? (
          <p className="notice error-notice">{review.summary.worldbookError}</p>
        ) : (
          <label className="ci-book">
            <input
              type="checkbox"
              aria-label={t("同时导入内嵌世界书")}
              checked={includeBook}
              disabled={busy}
              onChange={(e) => setIncludeBook(e.target.checked)}
            />
            <BookOpen size={16} />
            {t("同时导入内嵌世界书")} <small>{review.summary.worldbookEntries} {t("个条目 · 可稍后绑定")}</small>
          </label>
        ))}
      {!!card.tags?.length && (
        <div className="ci-tags">
          {card.tags.slice(0, 12).map((tag: string, i: number) => (
            <span key={i}>{tag}</span>
          ))}
        </div>
      )}
      {sections.map(
        ([key, label]) =>
          card[key]?.trim() && (
            <section key={key}>
              <h4>{t(label)}</h4>
              <MarkdownContent text={card[key]} />
            </section>
          ),
      )}
      {!!card.greetings?.length && (
        <details>
          <summary>{t("其他开场白 ·")} {card.greetings.length}</summary>
          {card.greetings.map((text: string, i: number) => (
            <MarkdownContent key={i} text={text} />
          ))}
        </details>
      )}
      <details>
        <summary>{t("完整来源原文")}</summary>
        <RawSource text={review?.textPreview ?? source?.text} />
      </details>
    </div>
  )
}

function RawSource({ text }: any) {
  const [length, setLength] = useState(8000)
  return (
    <>
      <pre className="audit-code">{text?.slice(0, length)}</pre>
      {text?.length > length && <Button onClick={() => setLength(length + 8000)}>{t("加载更多")}</Button>}
    </>
  )
}

export function Conversion({
  source,
  sources,
  readSource,
  characters,
  profiles,
  form,
  update,
  busy,
  savedBook,
  bind,
}: any) {
  const { mode, amount, userMap, instructions, model } = form
  return (
    <>
      <aside className="ci-rail ci-reference">
        <label className="field">
          <span>{t("角色来源")}</span>
          <Select
            aria-label={t("转换角色来源")}
            value={source.id}
            disabled={busy}
            onChange={(e) => readSource(e.target.value)}
          >
            {sources.map((s: any) => (
              <option key={s.sourceId} value={s.sourceId}>
                {s.characterName} · {s.name}
              </option>
            ))}
          </Select>
        </label>
        <div className="ci-scroll">
          <h3>{source.sourcePreview.name || source.name}</h3>
          <MarkdownContent text={source.sourcePreview.description || source.sourcePreview.personality} />
        </div>
        {savedBook && (
          <Button disabled={busy} onClick={bind}>
            <BookOpen size={14} />
            {t("绑定刚导入的世界书")}
          </Button>
        )}
      </aside>
      <div className="ci-pane" key={source.id}>
        <div className="ci-modes">
          {(
            [
              ['extract', '忠实提取', '只整理原卡信息，保留未知项。', Feather],
              ['adapt', '结合本作改编', '融入本作设定，标记新增内容。', Sparkles],
            ] as const
          ).map(([id, title, text, Icon]) => (
            <button
              key={id}
              type="button"
              className={mode === id ? 'active' : ''}
              aria-label={title}
              aria-pressed={mode === id}
              disabled={busy}
              onClick={() => update({ mode: id })}
            >
              <Icon size={19} />
              <strong>{title}</strong>
              {mode === id && <Check size={15} />}
              <small>{text}</small>
            </button>
          ))}
        </div>
        <div className="ci-grid">
          <label className="field">
            <span>{t("转换模型")}</span>
            <Select
              aria-label={t("角色转换模型")}
              value={model}
              disabled={busy}
              onChange={(e) => update({ model: e.target.value })}
            >
              <option value="">{t("沿用设定模型")}</option>
              {profiles.map((p: any) => (
                <option value={p.id} key={p.id}>
                  {p.name || p.model}
                </option>
              ))}
            </Select>
          </label>
          <label className="field">
            <span>{t("{{user}} 对应人物")}</span>
            <input
              aria-label={t("用户人物映射")}
              disabled={busy}
              list="import-character-identities"
              value={userMap}
              onChange={(e) => update({ userMap: e.target.value })}
              placeholder={t("可选，留空则待定")}
            />
            <datalist id="import-character-identities">
              {Array.from(new Set<string>(characters.map((c: any) => c.title))).map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          </label>
          {mode === 'adapt' && (
            <label className="field">
              <span>{t("参考人数 · 可选")}</span>
              <input
                aria-label={t("改编参考人数")}
                type="number"
                min={1}
                max={150}
                disabled={busy}
                placeholder={t("按需生成")}
                value={amount}
                onChange={(e) => update({ amount: e.target.value })}
              />
            </label>
          )}
        </div>
        <label className="field">
          <span>{t("补充要求")}</span>
          <textarea
            aria-label={t("角色转换要求")} data-field="card-requirements"
            disabled={busy}
            rows={5}
            value={instructions}
            onChange={(e) => update({ instructions: e.target.value })}
            placeholder={t("希望保留的设定、改编方向或人物定位…")}
          />
        </label>
      </div>
    </>
  )
}

const labels: Record<string, string> = {
  name: '姓名',
  identity: '身份与职责',
  appearance: '外貌',
  personality: '性格与行为',
  motivation: '动机与目标',
  aliases: '别名',
  abilities: '能力',
  resources: '资源',
  relationships: '人物关系',
  pastEvents: '已确认背景经历',
  currentCondition: '当前处境',
  knowledge: '人物已知信息',
  customFields: '其他资料',
  plan: '未来计划',
  'authorNotes.notes': '作者说明',
  'authorNotes.secrets': '作者秘密',
}
const listFields = ['aliases', 'abilities', 'resources', 'knowledge']
const format = (value: any): string =>
  Array.isArray(value)
    ? value.map((x) => x?.description ?? x).join('\n')
    : value && typeof value === 'object'
      ? Object.entries(value)
          .map(([k, v]) => k + ' · ' + v)
          .join('\n')
      : (value ?? '')
const getField = (card: any, key: string) =>
  key.startsWith('authorNotes.')
    ? card.authorNotes?.[key.slice(12)]
    : key === 'plan'
      ? card.plan
      : card.state?.[key]

export function CandidateDetail({
  draft,
  edit,
  resolution,
  remember,
  chooseMatch,
  characters,
  volumes,
  count,
  busy,
  loadingTarget,
  discussion,
}: any) {
  const { match, entry, fields, target } = resolution
  const state = draft.characterState ?? {},
    notes = draft.characterAuthorNotes ?? {}
  const change = (key: string, value: any) => edit({ characterState: { ...state, [key]: value } })
  const field = (key: string) => {
    const list = listFields.includes(key)
    return (
      <label className="field" key={key}>
        <span>
          {labels[key]}
          {list ? t(" · 每行一项") : ''}
        </span>
        <textarea
          aria-label={t("候选{0}", labels[key])}
          rows={3}
          value={list ? (state[key] ?? []).join('\n') : (state[key] ?? '')}
          onChange={(e) => change(key, list ? e.target.value.split('\n') : e.target.value)}
        />
      </label>
    )
  }
  const relations = state.relationships ?? []
  const extras: [string, string][] = draft.extras ?? Object.entries(state.customFields ?? {})
  const known = [
    ...new Map<string, any>(
      characters.filter((c: any) => c.characterId).map((c: any) => [c.characterId, c]),
    ).values(),
  ]
  return (
    <div className="ci-pane character-import-detail">
      <fieldset disabled={!!draft.adoptedId || busy}>
        <div className="ci-identity">
          <label className="field">
            <span>{t("候选名称")}</span>
            <input
              aria-label={t("导入候选名称")}
              value={draft.title}
              onChange={(e) =>
                edit({ title: e.target.value, characterState: { ...state, name: e.target.value } })
              }
            />
          </label>
          {!draft.adoptedId && (
            <>
              <label className="field">
                <span>{t("人物身份")}</span>
                <Select
                  aria-label={t("关联已有角色")}
                  value={match}
                  disabled={busy}
                  onChange={(e) => void chooseMatch(e.target.value)}
                >
                  <option value="">{t("新增人物")}</option>
                  {characters.map((c: any) => (
                    <option key={c.id} value={c.id}>
                      {c.title} · {volumes.find((v: any) => v.id === c.volume)?.title}
                    </option>
                  ))}
                </Select>
              </label>
              <label className="field">
                <span>{t("生效章节")}</span>
                <input
                  aria-label={t("角色生效章")}
                  type="number"
                  min={1}
                  max={count}
                  value={entry}
                  disabled={loadingTarget}
                  onChange={(e) => remember({ entry: numberDraft(e.target.value) })}
                />
              </label>
            </>
          )}
        </div>
        {!draft.adoptedId && (
          <>
            {!match && characters.some((c: any) => c.title === draft.title.trim()) && (
              <p className="ci-warning">{t("本作已有同名人物「")}{draft.title.trim()}」</p>
            )}
            {match &&
              (loadingTarget ? (
                <p className="hint">{t("正在读取关联人物…")}</p>
              ) : target === null ? (
                <p className="hint">{t("沿用该人物身份，在本卷新增角色卡。")}</p>
              ) : target === undefined ? (
                <p className="ci-warning">{t("关联资料尚未读取，请重新选择人物。")}</p>
              ) : (
                <details className="ci-compare" open>
                  <summary>{t("合并字段 · 已选")} {fields.length} {t("项")}</summary>
                  <div className="ci-compare-row">
                    <span>{t("选择字段")}</span>
                    <span>{t("本卷原有资料")}</span>
                    <span>{t("候选资料")}</span>
                  </div>
                  {Object.entries(labels).map(([key, label]) => {
                    const old = format(getField(target.character, key)),
                      next = format(getField({ state, plan: draft.characterPlan, authorNotes: notes }, key))
                    return (
                      <div className="ci-compare-row" key={key}>
                        <label>
                          <input
                            type="checkbox"
                            aria-label={t("合并{0}", label)}
                            checked={fields.includes(key)}
                            onChange={(e) =>
                              remember({
                                fields: e.target.checked
                                  ? [...fields, key]
                                  : fields.filter((f: string) => f !== key),
                              })
                            }
                          />
                          {t(label)}
                        </label>
                        <pre>{old || '—'}</pre>
                        <pre>{next || (old ? t("清空此项") : '—')}</pre>
                      </div>
                    )
                  })}
                </details>
              ))}
          </>
        )}
        <div className="ci-grid">{['identity', 'appearance', 'personality', 'motivation'].map(field)}</div>
        <details>
          <summary>{t("经历、能力与已知信息")}</summary>
          <div className="ci-grid">
            {['pastEvents', 'currentCondition', 'aliases', 'abilities', 'resources', 'knowledge'].map(field)}
          </div>
        </details>
        <details>
          <summary>
            {t("人物关系 ·")} {relations.length}　{t("其他资料 ·")} {extras.length}
          </summary>
          <h4>{t("人物关系")}</h4>
          {relations.map((rel: any, i: number) => {
            const update = (patch: any) =>
              change(
                'relationships',
                relations.map((r: any, j: number) => (i === j ? { ...r, ...patch } : r)),
              )
            return (
              <div className="ci-pair" key={i}>
                <Select
                  aria-label={t("关系人物 {0}", i + 1)}
                  disabled={busy || !!draft.adoptedId}
                  value={rel.targetCharacterId ?? ''}
                  onChange={(e) => update({ targetCharacterId: e.target.value || null })}
                >
                  <option value="">{t("待确定")}</option>
                  {known.map((c) => (
                    <option key={c.id} value={c.characterId}>
                      {c.title}
                    </option>
                  ))}
                </Select>
                <textarea
                  rows={2}
                  aria-label={t("关系描述 {0}", i + 1)}
                  value={rel.description}
                  onChange={(e) => update({ description: e.target.value })}
                />
                <button
                  className="icon-button"
                  type="button"
                  aria-label={t("删除关系")}
                  onClick={() =>
                    change(
                      'relationships',
                      relations.filter((_: any, j: number) => i !== j),
                    )
                  }
                >
                  <Trash2 size={15} />
                </button>
              </div>
            )
          })}
          <Button
            onClick={() =>
              change('relationships', [...relations, { targetCharacterId: null, description: '' }])
            }
          >
            <Plus size={14} />
            {t("添加关系")}
          </Button>
          <h4>{t("其他资料")}</h4>
          {extras.map(([name, value], i) => {
            const update = (row: string[]) => edit({ extras: extras.map((r, j) => (i === j ? row : r)) })
            return (
              <div className="ci-pair" key={i}>
                <input
                  aria-label={t("资料名称 {0}", i + 1)}
                  value={name}
                  onChange={(e) => update([e.target.value, value])}
                />
                <textarea
                  rows={2}
                  aria-label={t("资料内容 {0}", i + 1)}
                  value={value}
                  onChange={(e) => update([name, e.target.value])}
                />
                <button
                  className="icon-button"
                  type="button"
                  aria-label={t("删除资料")}
                  onClick={() => edit({ extras: extras.filter((_, j) => i !== j) })}
                >
                  <Trash2 size={15} />
                </button>
              </div>
            )
          })}
          <Button onClick={() => edit({ extras: [...extras, ['', '']] })}>
            <Plus size={14} />
            {t("添加资料")}
          </Button>
        </details>
        <details>
          <summary>{t("未来计划与作者备注")}</summary>
          <label className="field">
            <span>{t("未来计划")}</span>
            <textarea
              aria-label={t("候选未来计划")}
              rows={3}
              value={draft.characterPlan ?? ''}
              onChange={(e) => edit({ characterPlan: e.target.value })}
            />
          </label>
          <div className="ci-grid">
            {['notes', 'secrets'].map((key) => (
              <label className="field" key={key}>
                <span>{labels['authorNotes.' + key]}</span>
                <textarea
                  aria-label={t('候选') + labels['authorNotes.' + key]}
                  rows={3}
                  value={notes[key] ?? ''}
                  onChange={(e) => edit({ characterAuthorNotes: { ...notes, [key]: e.target.value } })}
                />
              </label>
            ))}
          </div>
        </details>
      </fieldset>
      <details>
        <summary>{t("来源引文与转换说明")}</summary>
        <MarkdownContent text={discussion} />
        {draft.evidence?.map((quote: string, i: number) => (
          <blockquote key={i}>{quote}</blockquote>
        ))}
        {draft.unverifiedEvidence?.length > 0 && (
          <p className="hint">{t("有")} {draft.unverifiedEvidence.length} {t("段引文未在来源中定位，请核对。")}</p>
        )}
      </details>
    </div>
  )
}
