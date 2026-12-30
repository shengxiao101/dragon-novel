import {t} from '../../../shared/language.mjs'
import {useLayoutEffect,useEffect,useRef,useState} from 'react'
import {Plus,Save} from 'lucide-react'

type Props={
  initialEntries:string[]
  onDirtyChange?:(dirty:boolean)=>void
  saving:boolean
  onSave:(entries:string[])=>Promise<boolean>
}

const MAX_RULES_LENGTH=32000

export function GeneralRulesEditor({initialEntries,saving,onSave,onDirtyChange}:Props){
  const [entries,setEntries]=useState(()=>initialEntries.length?initialEntries:[''])
  const [selected,setSelected]=useState(0)
  const activeEntry=useRef<HTMLButtonElement>(null)
  const editor=useRef<HTMLTextAreaElement>(null)
  const filledEntries=entries.filter(entry=>entry.trim())
  const dirty=JSON.stringify(filledEntries)!==JSON.stringify(initialEntries.filter(entry=>entry.trim()))
  useLayoutEffect(()=>onDirtyChange?.(dirty),[dirty,onDirtyChange])
  const tooLong=filledEntries.join('\n\n').length>MAX_RULES_LENGTH

  useEffect(()=>{
    activeEntry.current?.scrollIntoView({block:'nearest',inline:'nearest'})
  },[selected,entries.length])

  function addEntry(){
    setEntries([...entries,''])
    setSelected(entries.length)
    editor.current?.focus({preventScroll:true})
  }

  async function save(){
    if(tooLong||!await onSave(filledEntries))return
    const earlierEntries=entries.slice(0,selected).filter(entry=>entry.trim()).length
    setSelected(Math.max(0,Math.min(earlierEntries,filledEntries.length-1)))
    setEntries(filledEntries.length?filledEntries:[''])
  }

  return <fieldset className="settings-form general-rules-editor" disabled={saving}>
    <label htmlFor="general-rule-content">{t("所有创作任务共用的规则")}</label>
    <div className="general-rules-toolbar">
      <button type="button" className="general-rules-add" aria-label={t("新增规则条目")} title={t("新增规则条目")} onClick={addEntry}>
        <Plus size={17} aria-hidden="true"/>
      </button>
      <div className="general-rules-entries" role="group" aria-label={t("规则条目")}>
        {entries.map((_,index)=><button type="button" key={index}
          ref={index===selected?activeEntry:undefined} aria-pressed={index===selected}
          onClick={()=>setSelected(index)}>{t("第 {0} 条", index+1)}</button>)}
      </div>
    </div>
    <div className="field general-rules-field">
      <textarea id="general-rule-content" ref={editor} value={entries[selected]} rows={12}
        placeholder={t("输入这条通用规则…")}
        onChange={event=>setEntries(entries.map((entry,index)=>index===selected?event.target.value:entry))}/>
    </div>
    <footer className="modal-actions">
      <p className={tooLong?'hint warning-text':'hint'}>{tooLong?t("所有规则合计不得超过 32,000 字符。"):t("留空后保存可移除条目。")}</p>
      <button type="button" className="button primary" disabled={tooLong} onClick={()=>void save()}>
        <Save size={15} aria-hidden="true"/>{t("保存通用规则")}
      </button>
    </footer>
  </fieldset>
}
