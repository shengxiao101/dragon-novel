import {t} from '../../../shared/language.mjs'
import React,{useEffect,useRef,useState} from 'react'
import {Check,ChevronDown,Download,Link2,LoaderCircle,Plus,Save,Search,Server,ShieldCheck,StopCircle,Trash2,X} from 'lucide-react'
import {request} from './api'
import {Select} from './Select'
import {integerInRange,numberDraft,type NumberDraft} from './number-input'
import {DEFAULT_MODEL_CONTEXT,DEFAULT_MODEL_OUTPUT,defaultModelOutput,MAX_CONFIGURED_MODELS,MAX_MODEL_TOKENS} from '../../packages/provider-gateway/provider-records.mjs'

type LimitKey='contextLimit'|'outputReserve'
type Limits=Partial<Record<LimitKey,number>>
type ModelCatalog={models:string[];limits:Record<string,Limits>;selection:string[]}
type Model={id:string;name:string;model:string;protocol:string;contextLimit:NumberDraft;outputReserve:NumberDraft;timeout:NumberDraft;maxRetries:number;requestStreamUsage?:boolean;providerId?:string;providerName?:string;systemPolicy?:{semantics:string;evidence:string;version?:number;binding?:{baseUrl:string;model:string;protocol:string}};apiLimits?:Limits;limitSources?:Partial<Record<LimitKey,'api'|'manual'|'default'>>}
type Provider={id:string;name:string;baseUrl:string;protocol:string;keyConfigured?:boolean;keyWritable?:boolean;models:Model[];apiKey:string;clearKey?:boolean}
type Settings={revision:number;providers?:Omit<Provider,'models'|'apiKey'>[];profiles:Model[];defaults:Record<string,string>;works?:Record<string,Record<string,string>>}
type Props={value:Settings;onChanged:(value:Settings)=>void;run:(fn:()=>Promise<unknown>,message?:string)=>Promise<unknown>|undefined;onDirtyChange?:(dirty:boolean)=>void;onBusyChange:(busy:boolean)=>void}
function differentOrigin(url:string,saved:string){
  try{return new URL(url).origin!==new URL(saved).origin}catch{return false}
}
const roles=[['global','默认模型'],['setting','设定模型'],['prose','正文模型'],['review','校验模型']]
const newId=(kind:string)=>`${kind}-${crypto.randomUUID()}`
const defaultLimits={contextLimit:DEFAULT_MODEL_CONTEXT,outputReserve:DEFAULT_MODEL_OUTPUT,limitSources:{contextLimit:'default',outputReserve:'default'} as Model['limitSources']}
const newModel=(model='',protocol='chat-completion'):Model=>({id:newId('model'),name:model,model,protocol,...defaultLimits,timeout:600,maxRetries:0})
const providersOf=(data:Settings):Provider[]=>(data.providers??data.profiles.map((p:Model&{baseUrl?:string;keyConfigured?:boolean})=>({id:p.id,name:p.name,baseUrl:p.baseUrl??'',protocol:p.protocol,keyConfigured:p.keyConfigured}))).map(p=>({...p,protocol:p.protocol??'chat-completion',apiKey:'',models:data.profiles.filter(m=>(m.providerId??m.id)===p.id).map(m=>({...m,protocol:p.protocol??m.protocol}))}))
const withApiLimits=(model:Model,limits?:Limits,keepManual=false):Model=>{
  if(!limits||(limits.contextLimit===undefined&&limits.outputReserve===undefined))return model
  const next={...model,apiLimits:{...model.apiLimits,...limits},limitSources:{...model.limitSources}}
  const {contextLimit,outputReserve}=limits
  const manual=(key:LimitKey)=>keepManual&&(model.limitSources?.[key]??'manual')==='manual'
  const validOutput=typeof outputReserve==='number'&&Number.isInteger(outputReserve)&&outputReserve>=1&&outputReserve<=MAX_MODEL_TOKENS
  if(!manual('contextLimit')&&integerInRange(contextLimit,512,MAX_MODEL_TOKENS)&&(!manual('outputReserve')||typeof model.outputReserve==='number'&&model.outputReserve<contextLimit)){
    next.contextLimit=contextLimit;next.limitSources.contextLimit='api'
  }
  if(typeof next.contextLimit==='number'){
    if(!manual('outputReserve')&&validOutput&&outputReserve<next.contextLimit){next.outputReserve=outputReserve;next.limitSources.outputReserve='api'}
    if(next.limitSources.outputReserve==='default'||typeof next.outputReserve==='number'&&next.outputReserve>=next.contextLimit){next.outputReserve=defaultModelOutput(next.contextLimit);next.limitSources.outputReserve='default'}
  }
  return next
}
const limitOrigin=(model:Model,key:LimitKey)=>({api:'来自 API',manual:'手动设置',default:'兼容默认值'}[model.limitSources?.[key]??'manual'])
const modelNumbersValid=(model:Model)=>integerInRange(model.contextLimit,512,MAX_MODEL_TOKENS)&&integerInRange(model.outputReserve,1,model.contextLimit-1)&&integerInRange(model.timeout,1,3600)
const Button=({primary=false,children,...props}:React.ButtonHTMLAttributes<HTMLButtonElement>&{primary?:boolean})=><button type="button" className={`button ${primary?'primary':'secondary'}`} {...props}>{children}</button>

/** Provider drafts stay in the view; credentials and network operations belong to the host. */
export function ModelSettings({value,onChanged,run,onBusyChange,onDirtyChange}:Props){
  const [data,setData]=useState(value),[drafts,setDrafts]=useState(()=>providersOf(value)),[expanded,setExpanded]=useState(''),[editing,setEditing]=useState('')
  const [defaults,setDefaults]=useState<Record<string,string>>({...value.defaults}),[busy,setBusy]=useState(''),[catalog,setCatalog]=useState<Record<string,ModelCatalog>>({}),[search,setSearch]=useState(''),[tested,setTested]=useState<Record<string,string>>({})
  const locked=useRef(false),active=useRef<string|null>(null),alive=useRef(true)
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;if(active.current){request('settings.cancel',{requestId:active.current}).catch(()=>{});active.current=null}}},[])
  // Compare actual changes, including edits on collapsed cards. Keep credentials out of snapshots.
  const savedProviders=React.useMemo(()=>new Map(providersOf(data).map(p=>[p.id,p])),[data])
  const dirty=React.useMemo(()=>{
    const ids=new Set<string>()
    for(const p of drafts){
      const saved=savedProviders.get(p.id)
      if(!saved||p.apiKey||p.clearKey||p.name!==saved.name||p.baseUrl!==saved.baseUrl||p.protocol!==saved.protocol||
        JSON.stringify(p.models)!==JSON.stringify(saved.models))ids.add(p.id)
    }
    return ids
  },[drafts,savedProviders])
  const hasChanges=dirty.size>0||roles.some(([key])=>(defaults[key]??'')!==(data.defaults[key]??''))
  React.useLayoutEffect(()=>onDirtyChange?.(hasChanges),[hasChanges,onDirtyChange])
  useEffect(()=>{if(value.revision!==data.revision){setData(value);setDefaults(current=>Object.fromEntries(roles.map(([key])=>[key,current[key]===(data.defaults[key]??'')||current[key]===undefined?value.defaults[key]??'':current[key]])))}},[value])
  const discardCatalog=(id:string)=>setCatalog(current=>{
    if(!current[id])return current
    const next={...current}
    delete next[id]
    return next
  })
  const replace=(id:string,change:Partial<Provider>)=>{
    if(locked.current)return
    setDrafts(current=>current.map(p=>p.id===id?{...p,...change,...('protocol'in change||'baseUrl'in change?{models:(change.models??p.models).map(model=>({...model,...('baseUrl'in change?{...defaultLimits,apiLimits:undefined}:{}),protocol:change.protocol??p.protocol,systemPolicy:undefined,requestStreamUsage:undefined}))}:{})}:p));setTested({})
    if('baseUrl'in change||'apiKey'in change||'clearKey'in change)discardCatalog(id)
  }
  const updateModel=(provider:Provider,id:string,change:Partial<Model>)=>replace(provider.id,{models:provider.models.map(model=>{
    if(model.id!==id)return model
    const next={...model,...change,limitSources:{...model.limitSources}}
    for(const key of ['contextLimit','outputReserve'] as const)if(key in change)next.limitSources[key]='manual'
    if('model'in change)return withApiLimits({...next,...defaultLimits,systemPolicy:undefined,apiLimits:undefined,requestStreamUsage:undefined},catalog[provider.id]?.limits[next.model])
    return next
  })})
  const commit=(next:Settings)=>{
    setData(next);onChanged(next)
    const known=new Set(next.profiles.map(p=>p.id))
    setDefaults(current=>Object.fromEntries(roles.map(([key])=>[key,current[key]===(data.defaults[key]??'')||current[key]===undefined?next.defaults[key]??'':known.has(current[key])?current[key]:''])))
  }
  const execute=(name:string,fn:()=>Promise<unknown>,message?:string)=>{
    if(locked.current)return
    locked.current=true;setBusy(name);onBusyChange(true)
    return run(async()=>{try{return await fn()}finally{locked.current=false;active.current=null;if(alive.current){setBusy('');onBusyChange(false)}}},message)
  }
  const references=(ids:Set<string>)=>[
    ...roles.filter(([key])=>ids.has(data.defaults[key])).map(([,name])=>t(name)),
    ...Object.values(data.works??{}).flatMap(work=>roles.filter(([key])=>ids.has(work[key])).map(([,name])=>t('作品的{0}',t(name))))
  ]
  const modelSlots=(provider:Provider)=>MAX_CONFIGURED_MODELS-provider.models.length-data.profiles.filter(p=>(p.providerId??p.id)!==provider.id).length
  const save=(provider:Provider)=>{
    const removed=new Set(data.profiles.filter(m=>(m.providerId??m.id)===provider.id&&!provider.models.some(n=>n.id===m.id)).map(m=>m.id)),affected=references(removed)
    if(affected.length&&!window.confirm(t('移除的模型用于：{0}。保存后将清空这些绑定，请重新选择。继续保存？',[...new Set(affected)].join('、'))))return
    return execute(`save:${provider.id}`,async()=>{
      const ids=provider.models.filter(model=>model.model.trim()&&Object.values(model.limitSources??{}).includes('default')).map(model=>model.model.trim())
      let models=provider.models
      if(ids.length&&!provider.clearKey&&(provider.apiKey.trim()||provider.keyConfigured)){
        const requestId=crypto.randomUUID();active.current=requestId
        const result=await request('settings.model-limits',{requestId,provider,modelIds:ids})
        if(!alive.current||active.current!==requestId||result.cancelled)return
        active.current=null
        const requested=new Set(ids)
        models=models.map(model=>requested.has(model.model.trim())?withApiLimits(model,result.modelLimits?.[model.model.trim()],true):model)
      }
      const initialDefault=data.profiles.length===0&&!data.defaults.global&&provider.models.length?{global:provider.models[0].id}:undefined
      const next=await request('settings.save',{revision:data.revision,provider:{...provider,models},confirmRemoval:affected.length>0,...(initialDefault?{defaults:initialDefault}:{})}) as Settings
      if(!alive.current)return
      commit(next);const saved=providersOf(next).find(p=>p.id===provider.id)!
      setDrafts(current=>current.map(p=>p.id===provider.id?saved:p))
      return next
    },t('供应商配置已保存'))
  }
  const remove=(provider:Provider)=>{
    if(busy||locked.current)return
    const saved=data.providers?.some(p=>p.id===provider.id)||data.profiles.some(p=>(p.providerId??p.id)===provider.id)
    const affected=references(new Set(data.profiles.filter(m=>(m.providerId??m.id)===provider.id).map(m=>m.id)))
    if(saved&&!window.confirm(t('删除“{0}”及其模型配置？{1}作品内容不受影响。',provider.name,affected.length?t('相关用途（{0}）将清空，需要重新选择。',[...new Set(affected)].join('、')):'')))return
    const finish=()=>{discardCatalog(provider.id);setDrafts(current=>current.filter(p=>p.id!==provider.id));setExpanded('')}
    if(!saved){finish();return}
    return execute(`delete:${provider.id}`,async()=>{const next=await request('settings.save',{revision:data.revision,deleteProviderId:provider.id,confirmRemoval:true}) as Settings;if(alive.current){commit(next);finish()}return next},t('供应商已删除'))
  }
  const network=(provider:Provider,model?:Model)=>execute(`${model?'probe':'catalog'}:${model?.id??provider.id}`,async()=>{
    const requestId=crypto.randomUUID();active.current=requestId
    const result=await request(model?'settings.probe':'settings.models',{requestId,provider,...(model?{model}:{modelIds:provider.models.map(model=>model.model.trim())})})
    if(!alive.current||active.current!==requestId||result.cancelled)return
    if(model)setTested(current=>({...current,[model.id]:t('已通过 · {0} 秒',(result.elapsedMs/1000).toFixed(1))+(result.streamUsageFallback?t(' · 已省略流式用量参数'):'')}))
    else{
      const limits=result.modelLimits??{}
      const existing=new Set(provider.models.map(model=>model.model.trim()))
      const selection=result.models.filter((id:string)=>!existing.has(id)).slice(0,Math.max(0,modelSlots(provider)))
      setCatalog(current=>({...current,[provider.id]:{models:result.models,limits,selection}}))
      setSearch('')
      const models=provider.models.map(model=>withApiLimits(model,limits[model.model]))
      if(models.some((model,index)=>model!==provider.models[index])){setDrafts(current=>current.map(p=>p.id===provider.id?{...p,models}:p))}
    }
    return result
  })
  const cancel=()=>{if(active.current){const requestId=active.current;active.current=null;request('settings.cancel',{requestId}).catch(()=>{})}}
  const add=()=>{const provider:Provider={id:newId('provider'),name:t('新的供应商'),baseUrl:'',protocol:'chat-completion',apiKey:'',models:[]};setDrafts(current=>[...current,provider]);setExpanded(provider.id);setSearch('')}
  return <div className="settings-form provider-settings">
    <div className="provider-intro"><div><span className="eyebrow">MODEL PROVIDERS</span><h3>{t("为故事选择同行者")}</h3><p>{t("一张供应商卡片，管理同一地址与密钥下的多个模型。")}</p></div><Button disabled={!!busy} onClick={add}><Plus size={15}/>{t("添加供应商")}</Button></div>
    {!drafts.length&&<div className="provider-empty"><Server size={28}/><h4>{t("添加你的第一个供应商")}</h4><p>{t("填入 API 地址与密钥，再获取或手动添加模型。")}</p><Button primary onClick={add}><Plus size={15}/>{t("添加供应商")}</Button></div>}
    <div className="provider-list">{drafts.map(provider=>{
      const open=expanded===provider.id,directory=catalog[provider.id],models=directory?.models,existing=new Set(provider.models.map(m=>m.model.trim())),filtered=models?.filter(id=>id.toLowerCase().includes(search.toLowerCase()))??[]
      const selection=directory?.selection.filter(id=>!existing.has(id))??[]
      const slots=modelSlots(provider),selected=new Set(selection)
      const setSelection=(ids:string[])=>setCatalog(current=>({...current,[provider.id]:{...current[provider.id],selection:ids}}))
      const saved=data.providers?.find(item=>item.id===provider.id)
      const addressChanged=provider.keyConfigured&&saved&&differentOrigin(provider.baseUrl,saved.baseUrl)
      return <article data-card-kind="local" data-card-id={provider.id} data-card-title={provider.name} className={`provider-card ${open?'is-open':''}`} key={provider.id} aria-label={t("供应商 {0}", provider.name)}><button hidden data-card-delete disabled={!!busy} onClick={()=>remove(provider)}/>
        <button type="button" data-card-edit className="provider-card-heading" aria-expanded={open} aria-controls={`provider-${provider.id}`} disabled={!!busy} onClick={()=>{setExpanded(open?'':provider.id);setSearch('')}}>
          <span className="provider-emblem"><Server size={21} strokeWidth={1.5}/></span><span className="provider-heading-text"><strong>{provider.name||t("未命名供应商")}</strong><small>{provider.baseUrl||t("填写 API 地址以开始连接")}</small></span>
          <span className="provider-heading-meta"><span className={`provider-status ${dirty.has(provider.id)?'is-draft':''}`}>{dirty.has(provider.id)?t("未保存"):provider.keyConfigured?t("已配置密钥"):t("待配置密钥")}</span><small>{provider.models.length} {t("个模型")}</small></span><ChevronDown className="provider-chevron" size={17}/>
        </button>
        {open&&<div id={`provider-${provider.id}`} className="provider-card-body">
          <fieldset disabled={!!busy} className="provider-fields">
            <label className="field"><span>{t("供应商名称")}</span><input aria-label={t("供应商名称")} value={provider.name} maxLength={128} onChange={e=>replace(provider.id,{name:e.target.value})} placeholder={t("例如：我的中转站")}/></label>
            <label className="field"><span>{t("API 地址")}</span><input aria-label={t("API 地址")} value={provider.baseUrl} onChange={e=>replace(provider.id,{baseUrl:e.target.value})} placeholder="https://api.example.com/v1"/></label>
            <label className="field"><span>API Key <small>{provider.keyWritable===false?t("系统密钥服务不可用，请解锁后重启应用"):addressChanged?t("地址已变更，请重新填写或勾选清除密钥"):provider.keyConfigured?t("已加密保存；留空保留原密钥"):t("只保存在本机")}</small></span><input aria-label="API Key" type="password" autoComplete="off" value={provider.apiKey} maxLength={8192} placeholder={provider.clearKey?t("保存后清除密钥"):provider.keyConfigured?t("填写新密钥以替换"):t("填写供应商密钥")} onChange={e=>replace(provider.id,{apiKey:e.target.value,clearKey:false})}/></label>
            {provider.keyConfigured&&<label className="checkbox-row provider-clear-key"><input type="checkbox" checked={provider.clearKey??false} onChange={e=>replace(provider.id,{clearKey:e.target.checked,apiKey:''})}/>{t("保存时清除已存密钥")}</label>}
            <label className="field"><span>{t("接口协议")} <small>{t("此供应商的所有模型共用")}</small></span><Select aria-label={t("接口协议")} value={provider.protocol} onChange={e=>replace(provider.id,{protocol:e.target.value})}><option value="chat-completion">Chat Completions</option><option value="text-completion">Text Completions</option></Select></label>
            <div className="provider-model-toolbar"><div><h4>{t("模型列表")} <span>{provider.models.length}</span></h4><p>{t("获取后在可用名额内自动勾选，并读取 API 提供的模型上限。")}</p></div><div className="button-row"><Button disabled={!provider.baseUrl.trim()} onClick={()=>network(provider)}><Download size={14}/>{t("获取模型")}</Button><Button disabled={slots<=0} onClick={()=>{const model=newModel('',provider.protocol);replace(provider.id,{models:[...provider.models,model]});setEditing(model.id)}}><Plus size={14}/>{t("手动添加")}</Button></div></div>
            {models&&<section className="model-catalog" aria-label={t("可添加的模型")}><div className="model-catalog-search"><Search size={15}/><input aria-label={t("搜索模型")} placeholder={t("搜索模型 ID…")} value={search} onChange={e=>setSearch(e.target.value)}/><small>{models.length} {t("个")}</small></div><div className="model-catalog-list">{filtered.slice(0,80).map(id=><label className="model-catalog-option" key={id}><input type="checkbox" disabled={existing.has(id)||!selected.has(id)&&selected.size>=slots} checked={existing.has(id)||selected.has(id)} onChange={e=>setSelection(e.target.checked?[...selection,id]:selection.filter(item=>item!==id))}/><code>{id}</code>{existing.has(id)&&<small>{t("已添加")}</small>}</label>)}{!filtered.length&&<p className="hint">{models.length?t("没有匹配的模型"):t("目录为空，可以手动添加模型。")}</p>}</div>{filtered.length>80&&<p className="hint">{t("仅显示前 80 项，请搜索缩小范围。")}</p>}<div className="model-catalog-actions">{models.some(id=>!existing.has(id))&&<span className="hint">{t("可添加")} {Math.max(0,slots)} {t("个模型")}</span>}{selection.length>0&&<Button onClick={()=>setSelection([])}>{t("清空选择")}</Button>}<Button disabled={!selection.length||selection.length>slots} onClick={()=>{const added=selection.filter(id=>!existing.has(id)).map(id=>withApiLimits(newModel(id,provider.protocol),directory.limits[id]));replace(provider.id,{models:[...provider.models,...added]});setSelection([])}}><Check size={14}/>{t("添加所选模型")}{selection.length>0?`（${selection.length}）`:''}</Button></div></section>}
            <div className="provider-models">{provider.models.map(model=><section data-card-kind="local" data-card-id={model.id} data-card-title={model.name||model.model} className="provider-model" key={model.id} aria-label={t("模型 {0}", model.model||t('新模型'))}><div className="provider-model-heading"><button type="button" data-card-edit className="provider-model-toggle" aria-expanded={editing===model.id} onClick={()=>setEditing(editing===model.id?'':model.id)}><ChevronDown size={13}/><span><strong>{model.name||t("新模型")}</strong><code>{model.model||t("填写模型 ID")}</code></span></button><div className="provider-model-actions">{tested[model.id]&&<span className="model-test-result"><ShieldCheck size={12}/>{tested[model.id]}</span>}<Button disabled={!model.model.trim()||!provider.baseUrl.trim()||!modelNumbersValid(model)} onClick={()=>network(provider,model)}><Link2 size={13}/>{t("测试模型")}</Button><button type="button" className="icon-button" data-card-delete aria-label={t("移除模型 {0}", model.model||t('新模型'))} onClick={()=>replace(provider.id,{models:provider.models.filter(item=>item.id!==model.id)})}><Trash2 size={14}/></button></div></div>
              {editing===model.id&&<div className="provider-model-editor"><div className="two-fields"><label className="field"><span>{t("显示名称")}</span><input aria-label={t("模型显示名称")} maxLength={128} value={model.name} onChange={e=>updateModel(provider,model.id,{name:e.target.value})}/></label><label className="field"><span>{t("模型 ID")}</span><input aria-label={t("模型 ID")} maxLength={256} placeholder={t("填写供应商的准确模型 ID")} value={model.model} onChange={e=>updateModel(provider,model.id,{model:e.target.value,...(!model.name||model.name===model.model?{name:e.target.value}:{})})}/></label></div><details className="model-advanced"><summary>{t("高级参数")}</summary><div className="three-fields">{[['contextLimit','上下文上限',512,MAX_MODEL_TOKENS],['outputReserve','输出预算',1,MAX_MODEL_TOKENS],['timeout','请求超时（秒）',1,3600]].map(([key,label,min,max])=><label className="field" key={key}><span>{t(label)}{key!=='timeout'&&<small>{t(limitOrigin(model,key as LimitKey))}</small>}</span><input aria-label={t(String(label))} type="number" min={min} max={max} value={model[key as 'contextLimit']} onChange={e=>updateModel(provider,model.id,{[key]:numberDraft(e.target.value)})}/></label>)}</div><div className="two-fields"><label className="field"><span>{t("系统指令语义")}</span><Select aria-label={t("系统指令语义")} value={model.systemPolicy?.semantics??'unknown'} onChange={e=>updateModel(provider,model.id,{systemPolicy:{semantics:e.target.value,evidence:e.target.value==='unknown'?'not-declared':'用户配置 · 路线能力声明 v1',binding:{baseUrl:provider.baseUrl.replace(/\/$/,''),model:model.model,protocol:provider.protocol}}})}><option value="unknown">{t("未知 · 未声明能力")}</option><option value="single-leading">{t("仅使用首条系统指令")}</option><option value="cumulative">{t("已确认 · 多条系统指令累积")}</option><option value="replace-in-history">{t("已确认 · 历史系统指令完整替换")}</option></Select></label><label className="field"><span>{t("能力依据")}</span><input aria-label={t("系统语义能力依据")} disabled={!model.systemPolicy||model.systemPolicy.semantics==='unknown'} value={model.systemPolicy?.evidence??''} maxLength={256} placeholder={t("供应商文档或明确的路线能力说明")} onChange={e=>updateModel(provider,model.id,{systemPolicy:{...model.systemPolicy!,evidence:e.target.value}})}/></label></div>{provider.protocol==='chat-completion'&&<label className="checkbox-row"><input type="checkbox" aria-label={t("请求返回流式用量")} checked={model.requestStreamUsage!==false} onChange={e=>updateModel(provider,model.id,{requestStreamUsage:e.target.checked})}/>{t("请求返回流式用量")} <small className="hint">{t("接口需支持 include_usage")}</small></label>}<p className="hint">{t("当前新任务采用缓存优先布局，动态 system 统一后置。此处记录路线能力，不改变后置策略；地址、模型或协议变化后声明失效，模型测试不推定此能力。")}</p><p className="hint">{model.apiLimits?t("API 返回：上下文 {0}，最大输出 {1}。", model.apiLimits.contextLimit??t('未提供'), model.apiLimits.outputReserve??t('未提供')):t("API 未提供上限，当前为兼容值或已保存设置。")} {t("获取模型或保存时会查询实际限额。缺失字段使用默认值，输出预算须低于上下文上限。")}</p></details></div>}
            </section>)}</div>
            {!provider.models.length&&<p className="provider-model-empty">{t("还没有添加模型。可以先保存供应商，稍后再添加。")}</p>}
            <div className="provider-card-footer"><button type="button" data-card-delete className="provider-delete" onClick={()=>remove(provider)}><Trash2 size={13}/>{t("删除供应商")}</button><div className="button-row"><Button disabled={!dirty.has(provider.id)} onClick={()=>{const original=savedProviders.get(provider.id);if(original){setDrafts(current=>current.map(p=>p.id===provider.id?original:p));discardCatalog(provider.id);setTested({})}else remove(provider)}}><X size={13}/>{t("放弃修改")}</Button><Button primary disabled={slots<0||!provider.models.every(modelNumbersValid)} onClick={()=>save(provider)}><Save size={14}/>{t("保存供应商")}</Button></div></div>
          </fieldset>
        </div>}
      </article>
    })}</div>
    {busy&&<div className="provider-progress" role="status"><LoaderCircle size={15} className="spin"/>{busy.startsWith('catalog:')?t("正在获取模型目录…"):busy.startsWith('probe:')?t("正在测试模型…"):active.current?t("正在查询模型限额…"):t("正在保存配置…")}{active.current&&<Button onClick={cancel}><StopCircle size={13}/>{t("取消请求")}</Button>}</div>}
    <fieldset className="provider-assignments" disabled={!!busy}><div className="provider-section-heading"><span className="provider-emblem"><ShieldCheck size={20}/></span><div><h3>{t("创作用途")}</h3></div></div><div className="two-fields">{roles.map(([key,label])=><label className="field" key={key}><span>{t(label)}</span><Select aria-label={t(label)} value={defaults[key]??''} onChange={e=>setDefaults(current=>({...current,[key]:e.target.value}))}><option value="">{key==='global'?t("请选择默认模型"):defaults.global?t('默认 · ')+(data.profiles.find(model=>model.id===defaults.global)?.name??t('未指定')):t("沿用默认模型")}</option>{data.profiles.map(model=><option key={model.id} value={model.id}>{model.providerName??drafts.find(p=>p.models.some(m=>m.id===model.id))?.name??t("供应商")} / {model.name}</option>)}</Select></label>)}</div><footer className="provider-assignment-footer"><span className="hint">{t("首次添加的第一个模型会设为默认模型。")}</span><Button primary onClick={()=>execute('assignments',async()=>{const next=await request('settings.save',{revision:data.revision,defaults}) as Settings;if(alive.current){commit(next);setDefaults({...next.defaults})}return next},t('创作用途已保存'))}><Save size={14}/>{t("保存用途分配")}</Button></footer></fieldset>
  </div>
}
