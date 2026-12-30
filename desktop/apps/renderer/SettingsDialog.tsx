import {t, getLanguage, languages, setLanguage} from '../../../shared/language.mjs'
import {hideNotice} from '../../../shared/update-state.mjs'
import {BasicSettings} from '../../../shared/BasicSettings.jsx'
import {Select} from './Select'
import React, { useLayoutEffect, useRef, useState } from 'react'
import { Settings2, ImagePlus, ScrollText, Link2, Database } from 'lucide-react'
import { request } from './api'
import { ComfySettings } from './ComfyUI'
import { ModelSettings } from './ModelSettings'
import { GeneralRulesEditor } from './GeneralRulesEditor'
import { Modal } from './Controls'
export function SettingsDialog({ theme, onTheme, blocked, value, onClose, run, onChanged }: any) {
  const [comfyBusy, setComfyBusy] = useState(false),
    [modelBusy, setModelBusy] = useState(false),
    [saving, setSaving] = useState(false)
  const [rulesDirty, setRulesDirty] = useState(false)
  const [modelDirty, setModelDirty] = useState(false)
  const [comfyDirty, setComfyDirty] = useState(false)
  const savingRef = useRef(false),
    [data, setData] = useState(value),
    [tab, setTab] = useState('basic')
  useLayoutEffect(()=>{if(tab==='basic')hideNotice()},[tab])
  const content = useRef<HTMLDivElement>(null)
  const [comfyOpened, setComfyOpened] = useState(false)
  useLayoutEffect(() => {
    content.current?.scrollTo(0, 0)
  }, [tab])
  const changed = (next: any) => {
    setData(next)
    onChanged(next)
  }
  const saveRules = async (entries: string[]) => {
    if (savingRef.current) return false
    savingRef.current = true
    setSaving(true)
    try {
      return (
        (await run(async () => {
          const next = await request('settings.save', {
            revision: data.revision,
            generalGenerationRuleEntries: entries,
          })
          changed(next)
          return true
        }, t('通用规则已保存'))) === true
      )
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }
  return (
    <Modal dirty={modelDirty || rulesDirty || comfyDirty} saving={saving || modelBusy || comfyBusy} className="settings-dialog" title={t("设置")} description={t("模型连接、通用规则与个人偏好，都收在这里。")} onClose={()=>{if(!savingRef.current&&!modelBusy&&!comfyBusy)onClose()}} wide>
      <div className="settings-layout">
        <div className="settings-tabs">
          <button disabled={saving || comfyBusy || modelBusy} className={tab === 'basic' ? 'active' : ''} onClick={()=>setTab('basic')}>
            <Settings2 size={16}/>{t("基础设置")}
          </button>
          <button
            disabled={saving || comfyBusy || modelBusy}
            className={tab === 'model' ? 'active' : ''}
            onClick={() => setTab('model')}
          >
            <Link2 size={16} />
            {t("模型连接")}
          </button>
          <button
            disabled={saving || comfyBusy || modelBusy}
            className={tab === 'rules' ? 'active' : ''}
            onClick={() => setTab('rules')}
          >
            <ScrollText size={16} />
            {t("通用规则")}
          </button>
          <button
            disabled={saving || comfyBusy || modelBusy}
            className={tab === 'comfy' ? 'active' : ''}
            onClick={() => {
              setComfyOpened(true)
              setTab('comfy')
            }}
          >
            <ImagePlus size={16} />
            {t("ComfyUI 立绘")}
          </button>
          <div className="settings-storage">
            <Database size={17} />
            <b>{t("本地作品库")}</b>
            <span>SQLite · WAL</span>
            <small>{t("密钥通过系统密钥服务加密保存。")}</small>
          </div>
        </div>
        <div className="settings-content" ref={content}>
          <div hidden={tab !== 'basic'}>
            <BasicSettings dark={theme==='dark'} onTheme={(night:boolean)=>onTheme(night?'dark':'light')} kind={window.dragon?.updateKind??'setup'}
              blocked={blocked||modelDirty||rulesDirty||comfyDirty}
              openRepo={(repo:string)=>window.dragon?.openRepo ? window.dragon.openRepo(repo) : window.open('https://github.com/'+repo,'_blank','noopener,noreferrer')}
              install={async (update:any)=>{
                if(!window.dragon?.installUpdate)return '请在正式安装包中使用自动更新'
                setSaving(true)
                try{return await window.dragon.installUpdate(update)}finally{setSaving(false)}
              }}>
              <Select aria-label={t("界面语言")} value={getLanguage()} onChange={event=>setLanguage(event.target.value)}>
                {languages.map(([code,name])=><option key={code} value={code}>{name}</option>)}
              </Select>
            </BasicSettings>
          </div>
          <div hidden={tab !== 'model'}>
            <ModelSettings onDirtyChange={setModelDirty} value={data} onChanged={changed} run={run} onBusyChange={setModelBusy} />
          </div>
          <div hidden={tab !== 'comfy'}>
            {comfyOpened && <ComfySettings onDirtyChange={setComfyDirty} run={run} onBusyChange={setComfyBusy} />}
          </div>
          <div hidden={tab !== 'rules'}>
            <GeneralRulesEditor
              onDirtyChange={setRulesDirty}
              initialEntries={data.generalGenerationRuleEntries ?? [data.generalGenerationRules ?? '']}
              saving={saving}
              onSave={saveRules}
            />
          </div>
        </div>
      </div>
    </Modal>
  )
}
