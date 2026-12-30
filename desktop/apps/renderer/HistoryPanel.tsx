import {t} from '../../../shared/language.mjs'
import { createPortal } from 'react-dom'
import React, { useState, useEffect, useRef } from 'react'
import { Feather, Layers, History, ChevronRight, Eye } from 'lucide-react'
import { Select } from './Select'
import { Button, Empty, Modal } from './Controls'
import { phases, statuses } from './workspace-labels'
import { QuickFind, matches } from './LibraryTools'
import { UsageSummary } from './UsageSummary'
function taskTitle(job: any) {
  if (job.kind === 'preparation') {
    const label = phases.find(p => p[0] === job.phase)?.[1]
    return label ? job.phase + ' · ' + t(label) : job.phase || t('创作工坊')
  }
  return t('正文创作 · 第 {0}{1} 章', job.firstChapter ?? 1, job.lastChapter > job.firstChapter ? '–' + job.lastChapter : '')
}

export function HistoryPanel({ snapshot, selectedId, covered, onSelect, openAudit }: any) {
  const origin = useRef<HTMLButtonElement | null>(null)
  const selected = selectedId && snapshot.jobs.find((job:any) => job.id === selectedId)
  const detail = selected && snapshot.job?.id === selectedId ? snapshot.job : null
  const showing = !!selected && !covered
  useEffect(() => {
    if (showing) document.querySelector<HTMLButtonElement>('.history-dialog header button')?.focus({preventScroll:true})
    else if (!selectedId) origin.current?.focus({preventScroll:true})
  }, [showing, selectedId])
  const [volume, setVolume] = useState(''),
    [kind, setKind] = useState(''),
    [state, setState] = useState(''),
    [q, setQ] = useState('')
  const jobs = snapshot.jobs.filter(
    (j: any) =>
      (!volume || j.volume === volume) &&
      (!kind || j.kind === kind) &&
      (!state || j.state === state) &&
      (/^\d+$/.test(q.trim())
        ? j.kind === 'prose' && j.firstChapter <= Number(q) && (j.lastChapter ?? j.firstChapter) >= Number(q)
        : matches(q, j.phase, j.reason, j.volume, taskTitle(j))),
  )
  return (
    <section className="panel history-panel" inert={showing}>
      <div className="panel-heading">
        <h3>{t("每一笔创作，都有迹可循")}</h3>
        <span className="hint">{jobs.length} {t("条任务记录")}</span>
      </div>
      <div className="collection-filters">
        <QuickFind label={t("搜索章号、阶段或原因")} value={q} onChange={setQ} />
        {snapshot.volumes.length > 1 && (
          <Select aria-label={t("记录卷号")} value={volume} onChange={(e) => setVolume(e.target.value)}>
            <option value="">{t("全部卷")}</option>
            {snapshot.volumes.map((v: any) => (
              <option key={v.id} value={v.id}>
                {v.title}
              </option>
            ))}
          </Select>
        )}
        <Select aria-label={t("任务类型")} value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">{t("全部任务")}</option>
          <option value="preparation">{t("创作工坊")}</option>
          <option value="prose">{t("正文创作")}</option>
        </Select>
        <Select aria-label={t("任务状态")} value={state} onChange={(e) => setState(e.target.value)}>
          <option value="">{t("全部状态")}</option>
          {[...new Set<string>(snapshot.jobs.map((j: any) => j.state))].map((k) => (
            <option key={k} value={k}>
              {t(statuses[k] ?? k)}
            </option>
          ))}
        </Select>
      </div>
      {!jobs.length && snapshot.jobs.length ? (
        <Empty title={t("没有匹配的任务")} />
      ) : jobs.length ? (
        <div className="history-list">
          {[...jobs].reverse().map((job: any) => (
            <button
              aria-haspopup="dialog"
              className={job.id === selectedId ? 'current' : ''}
              key={job.id}
              onClick={e => { origin.current=e.currentTarget; onSelect(job.id) }}
            >
              <span className={`history-icon ${job.state === 'completed' ? 'success' : ''}`}>
                {job.kind === 'preparation' ? <Layers size={20} /> : <Feather size={20} />}
              </span>
              <div>
                <h3>{taskTitle(job)}</h3>
                <p>{job.reason || snapshot.volumes.find((v: any) => v.id === job.volume)?.title || job.volume}</p>
              </div>
              <span className="badge">{t(statuses[job.state] ?? job.state)}</span>
              <ChevronRight size={17} />
            </button>
          ))}
        </div>
      ) : (
        <Empty
          icon={History}
          title={t("故事的旅程，正要开始")}
          description={t("开始一次创作后，请求与任务记录会保存在这里。")}
        />
      )}
      {showing && createPortal(
        <Modal wide className="history-dialog" title={t('创作记录')} onClose={() => onSelect('')}>
          <div className="history-summary">
            <div>
              <h3>{taskTitle(selected)}</h3>
              <span className="hint">{snapshot.volumes.find((v:any)=>v.id===selected.volume)?.title || selected.volume} · {selected.id.slice(0,8)}</span>
            </div>
            <span className="badge">{t(statuses[selected.state] ?? selected.state)}</span>
            <Button onClick={() => openAudit({jobId:selected.id})}><Eye size={14}/>{t('查看提示词拼接')}</Button>
          </div>
          {!detail ? <p role="status" className="hint">{t('正在读取记录…')}</p> : <>
            <UsageSummary job={detail}/>
            {detail.reason && <p className="history-reason">{detail.reason}</p>}
            <pre className="stream-output" tabIndex={0}>{detail.chapters?.map((c:any) => c.text).filter(Boolean).join('\n\n') ||
              detail.candidates?.cards?.map((card:any) => [card.title,card.content].filter(Boolean).join('\n')).join('\n\n') || t('尚无输出')}</pre>
          </>}
        </Modal>, document.body
      )}
    </section>
  )
}
