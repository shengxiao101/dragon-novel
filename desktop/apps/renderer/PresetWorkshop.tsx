import {t} from '../../../shared/language.mjs'
import React, { useEffect, useState } from 'react'
import { Link2, SlidersHorizontal, Upload, Library, Unlink2, Info } from 'lucide-react'
import { api, request } from './api'
import { Button, Empty, Modal } from './Controls'
import { QuickFind, matches } from './LibraryTools'
import { Select } from './Select'
import { ConfirmCardDelete } from './CardActions'
import { PresetEditor, type EditablePreset } from './PresetEditor'
import { reportError } from './notification-store.mjs'

const tabs = { project: '作品默认', setting: '设定创作', prose: '正文创作', review: '正文校验' }
type Slot = keyof typeof tabs
type Preset = {
  id: string
  sourceName: string
  latestRevision: number
  revisions: number[]
  projects: { id: string; title: string }[]
}
type Data = {
  presets: Preset[]
  bindings: { project: string; tasks: Partial<Record<Slot, string>>; pins: Partial<Record<Slot, number>> }
  effective: Partial<Record<Slot, { presetId: string; revision: number; mode: string; inheritedFrom?: string }>>
}
type Props = {
  projectId?: string
  run: (fn: () => Promise<unknown>) => Promise<unknown>
  notify: (text: string) => void
}

export function Presets({ projectId, run, notify }: Props) {
  const [data, setData] = useState<Data | null>(null),
    [tab, setTab] = useState<Slot>('project')
  const [editing, setEditing] = useState<EditablePreset | null>(null),
    [deleting, setDeleting] = useState<Preset | null>(null)
  const [copying, setCopying] = useState<{ id: string; revision: number; name: string } | null>(null)
  const [search, setSearch] = useState('')
  const [pending, setPending] = useState<Record<string, string>>({}),
    [busy, setBusy] = useState(false)
  const load = async () => setData(await request('presets.list', { projectId }))
  useEffect(() => {
    load().catch(reportError)
  }, [projectId])
  const act = async (fn: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    try {
      return await run(fn)
    } finally {
      setBusy(false)
    }
  }
  const importPreset = () =>
    act(async () => {
      const file = await api.openFile('preset')
      if (!file) return
      const result = await request('presets.import', { ...file, bind: false })
      setSearch('')
      await load()
      notify(result.reused ? t('全局库已有相同预设') : t('已导入全局预设库'))
    })
  const bind = (presetId: string, version = '') =>
    act(async () => {
      await request('presets.bind', {
        projectId,
        presetId,
        scope: tab === 'project' ? 'project' : 'task',
        taskType: tab === 'project' ? undefined : tab,
        revision: version ? Number(version) : null,
      })
      setPending({})
      await load()
      notify(t('当前作品的预设绑定已更新'))
    })
  const edit = (presetId: string) => act(async () => setEditing(await request('presets.read', { presetId })))
  const save = (text: string) =>
    act(async () => {
      if (!editing) return
      const result = await request('presets.save', {
        presetId: editing.id,
        expectedRevision: editing.revision,
        text,
      })
      await load()
      setEditing(null)
      notify(t('全局预设已保存 · r') + result.revision)
    })
  const copy = () =>
    act(async () => {
      if (!copying) return
      const result = await request('presets.copy', {
        presetId: copying.id,
        revision: copying.revision,
        name: copying.name,
      })
      setSearch('')
      await load()
      setCopying(null)
      notify(t('已创建独立预设「') + result.sourceName + '」')
    })
  if (!data) return <Empty title={t("正在读取预设库")} />
  const selected = tab === 'project' ? data.bindings.project : data.bindings.tasks[tab]
  const actual = data.effective[tab]
  const visible = data.presets.filter((p) => matches(search, p.sourceName, ...p.projects.map((w) => w.title)))
  return (
    <section className="preset-workshop">
      <section className="preset-intro panel">
        <div className="preset-emblem">
          <Library size={27} />
        </div>
        <div className="preset-title">
          <h2>
            {t("全局预设库")} <span className="count-pill">{data.presets.length} {t("份")}</span>
          </h2>
          <button
            className="icon-button"
            aria-label={t("预设使用说明")}
            title={t("预设使用说明")}
            onClick={() =>
              notify(
                projectId
                  ? t('点击编辑全局最新版，右键可复制。绑定只对当前作品生效。')
                  : t('预设由所有作品共享，打开作品后即可绑定。'),
              )
            }
          >
            <Info size={15} />
          </button>
        </div>
        <QuickFind label={t("搜索预设或作品")} value={search} onChange={setSearch} />
        <Button variant="primary" onClick={importPreset} disabled={busy}>
          <Upload size={16} />
          {t("导入预设")}
        </Button>
      </section>
      {projectId && (
        <div className="section-title preset-slots">
          <div className="tab-buttons">
            {(Object.keys(tabs) as Slot[]).map((id) => (
              <button
                key={id}
                className={tab === id ? 'active' : ''}
                onClick={() => {
                  setTab(id)
                  setPending({})
                }}
              >
                {tabs[id]}
              </button>
            ))}
          </div>
        </div>
      )}
      {data.presets.length && !visible.length ? (
        <Empty title={t("没有匹配的预设")} />
      ) : visible.length ? (
        <div className="preset-grid">
          {visible.map((preset) => {
            const bound = selected === preset.id,
              inherited = !bound && actual?.presetId === preset.id
            const inheritedVersion = inherited && actual?.mode === 'pinned' ? String(actual.revision) : ''
            const version = bound
              ? String(data.bindings.pins[tab] ?? '')
              : (pending[preset.id] ?? inheritedVersion)
            const label = bound
              ? t('当前使用')
              : inherited
                ? actual?.inheritedFrom
                  ? t('继承正文创作')
                  : t('继承作品默认')
                : projectId
                  ? t('可绑定')
                  : t('全局共享')
            const title = preset.projects.map((p) => '《' + p.title + '》').join('、')
            const sourceRevision = Number(version) || preset.latestRevision
            return (
              <article
                data-card-kind="local"
                data-card-id={preset.id}
                data-card-title={preset.sourceName}
                key={preset.id}
                className={'preset-card ' + (bound || inherited ? 'bound' : '')}
                onClick={() => edit(preset.id)}
              >
                <button
                  type="button"
                  data-card-edit
                  className="preset-card-open"
                  aria-label={t('编辑预设 ') + preset.sourceName}
                >
                  <div className="panel-heading">
                    <div className="preset-icon">
                      <SlidersHorizontal size={21} />
                    </div>
                    <span className={'badge ' + (bound || inherited ? 'success' : '')}>{t(label)}</span>
                  </div>
                  <h3>{preset.sourceName}</h3>
                  <span className="preset-meta" title={title}>
                    {t("最新 r")}{preset.latestRevision}　·　
                    {preset.projects.length ? preset.projects.length + t(' 部作品已绑定') : t("尚未绑定作品")}
                  </span>
                </button>
                <button
                  hidden
                  data-card-copy
                  onClick={(event) => {
                    event.stopPropagation()
                    setCopying({
                      id: preset.id,
                      revision: sourceRevision,
                      name: preset.sourceName.replace(/\.json$/i, '') + ' 副本.json',
                    })
                  }}
                />
                <button
                  hidden
                  data-card-delete
                  onClick={(event) => {
                    event.stopPropagation()
                    setDeleting(preset)
                  }}
                />
                {projectId && (
                  <footer onClick={(event) => event.stopPropagation()}>
                    <Select
                      aria-label={preset.sourceName + t(' 绑定版本')}
                      value={version}
                      disabled={busy}
                      onChange={(e) => {
                        if (bound) bind(preset.id, e.target.value)
                        else setPending((old) => ({ ...old, [preset.id]: e.target.value }))
                      }}
                    >
                      <option value="">{t("跟随最新")}</option>
                      {[...preset.revisions].reverse().map((n) => (
                        <option key={n} value={n}>
                          {t('锁定 r') + n}
                        </option>
                      ))}
                    </Select>
                    <Button
                      variant={bound ? 'secondary' : 'primary'}
                      disabled={busy}
                      onClick={() => (bound ? bind('') : bind(preset.id, version))}
                    >
                      {bound ? <Unlink2 size={14} /> : <Link2 size={14} />}
                      {bound ? t("解除绑定") : inherited ? t("单独绑定") : t("使用此预设")}
                    </Button>
                  </footer>
                )}
              </article>
            )
          })}
        </div>
      ) : (
        <Empty
          icon={SlidersHorizontal}
          title={t("为故事选一种声音")}
          description={t("导入酒馆 JSON 预设后，可以在不同作品间复用。")}
          action={
            <Button onClick={importPreset} disabled={busy}>
              <Upload size={15} />
              {t("导入第一份预设")}
            </Button>
          }
        />
      )}
      {editing && (
        <Modal wide title={t("编辑预设")} onClose={() => setEditing(null)}>
          <PresetEditor record={editing} onSave={save} onCancel={() => setEditing(null)} />
        </Modal>
      )}
      {copying && (
        <Modal
          title={t("复制预设")}
          description={t('复制 r') + copying.revision + t('，现有绑定保持不变。')}
          onClose={() => setCopying(null)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault()
              copy()
            }}
          >
            <label>
              {t("新预设名称")}
              <input
                autoFocus
                maxLength={255}
                value={copying.name}
                onChange={(e) => setCopying({ ...copying, name: e.target.value })}
              />
            </label>
            <footer className="modal-actions">
              <Button onClick={() => setCopying(null)}>{t("取消")}</Button>
              <Button type="submit" variant="primary" disabled={busy || !copying.name.trim()}>
                {t("确认复制")}
              </Button>
            </footer>
          </form>
        </Modal>
      )}
      {deleting && (
        <ConfirmCardDelete
          title={deleting.sourceName}
          description={
            t('将从全局库删除全部版本。') +
            (deleting.projects.length
              ? t('以下作品的相关绑定也会解除：') + deleting.projects.map((w) => '《' + w.title + '》').join('、')
              : t('尚无作品绑定。'))
          }
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await request('presets.delete', {
              presetId: deleting.id,
              expectedRevision: deleting.latestRevision,
              expectedProjects: deleting.projects.map((w) => w.id),
            })
            await load()
            notify(t('全局预设已删除'))
          }}
        />
      )}
    </section>
  )
}
