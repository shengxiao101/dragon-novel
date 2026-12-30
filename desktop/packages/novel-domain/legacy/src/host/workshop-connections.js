/** Workshop-owned model profiles. Secrets never enter project files or read responses. */
import { existsSync, mkdirSync, readFileSync, chmodSync, lstatSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { atomicWriteJson } from '../lib/fsx.js'
import { withFileLock } from '../runtime/locking.js'
import { OpenAICompatibleAdapter } from '../runtime/openai-compatible-adapter.js'
import { GenerationRequest, CancellationToken, streamUsageOption } from '../runtime/model-adapter.js'
import { resolveCredentials } from '../runtime/model-config.js'
import { validateTextTemplate, formatTextPrompt } from '../runtime/text-completion.js'
import { resolveSessionConnection } from './workshop-session-api.js'
import { projectModelFailure } from '../runtime/model-failure.js'
import { DEFAULT_GENERAL_GENERATION_RULES } from './unified-generation-rules.js'
import {upgradeProviderRecords,removedModelReferences,MAX_CONFIGURED_MODELS,DEFAULT_MODEL_CONTEXT,defaultModelOutput,MAX_MODEL_TOKENS} from '../../../../provider-gateway/provider-records.mjs'
import {boundSystemPolicy} from '../../../../provider-gateway/system-policy.mjs'

const fail = (code, reason) => ({ ok:false, code, reason })
const sameOrigin = (a,b) => new URL(a).origin === new URL(b).origin
const tasks = ['setting','prose','review']
const idPattern = /^[a-z][a-z0-9-]{0,47}$/
const MAX_GENERAL_RULES_LENGTH=32000

function normalizeRuleEntries(value) {
  if(!Array.isArray(value)||value.length>MAX_GENERAL_RULES_LENGTH||value.some(entry=>typeof entry!=='string'||entry.length>MAX_GENERAL_RULES_LENGTH))throw Error('通用规则条目无效。')
  const entries=value.filter(entry=>entry.trim())
  const text=entries.join('\n\n')
  if(text.length>MAX_GENERAL_RULES_LENGTH)throw Error('通用规则合计不得超过32000字符。')
  return {entries,text}
}

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback
  if (lstatSync(path).isSymbolicLink() || lstatSync(path).size > 1024 * 1024) throw Error('配置存储不是受支持的普通文件。')
  return JSON.parse(readFileSync(path,'utf8'))
}
function normalized(input) {
  if (!input || !idPattern.test(input.id)) throw Error('连接 ID 须为小写字母、数字或短横线。')
  const url=new URL(String(input.baseUrl??''))
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('请输入不含凭据和查询参数的 HTTP 模型地址。')
  const contextLimit=input.contextLimit??DEFAULT_MODEL_CONTEXT
  const profile={id:input.id,name:String(input.name??input.id).trim(),baseUrl:url.href.replace(/\/$/,''),model:String(input.model??'').trim(),protocol:input.protocol??'chat-completion',contextLimit,outputReserve:input.outputReserve??defaultModelOutput(contextLimit),timeout:input.timeout??120,maxRetries:input.maxRetries??2,textTemplate:validateTextTemplate(input.textTemplate??{}),logitBiasSupported:input.logitBiasSupported===true}
  if (!profile.name || profile.name.length>128 || !profile.model || profile.model.length>256 || !['chat-completion','text-completion'].includes(profile.protocol)) throw Error('请填写有效的连接名称、模型和协议。')
  if(input.requestStreamUsage!==undefined&&typeof input.requestStreamUsage!=='boolean')throw Error('流式用量设置无效')
  if(profile.protocol==='chat-completion'&&input.requestStreamUsage!==undefined)profile.requestStreamUsage=input.requestStreamUsage
  for(const [key,min,max] of [['contextLimit',512,MAX_MODEL_TOKENS],['outputReserve',1,MAX_MODEL_TOKENS],['timeout',1,3600],['maxRetries',0,5]]) if(!Number.isInteger(profile[key])||profile[key]<min||profile[key]>max) throw Error(`${key} 必须在 ${min} 至 ${max} 之间。`)
  if(profile.outputReserve>=profile.contextLimit) throw Error('输出上限必须小于上下文上限。')
  if(input.limitSources||input.contextLimit==null||input.outputReserve==null){profile.limitSources={};for(const field of ['contextLimit','outputReserve']){const source=input[field]==null?'default':input.limitSources?.[field];if(['api','manual','default'].includes(source))profile.limitSources[field]=source}}
  if(input.apiLimits){profile.apiLimits={};for(const field of ['contextLimit','outputReserve'])if(Number.isSafeInteger(input.apiLimits[field])&&input.apiLimits[field]>0&&input.apiLimits[field]<=MAX_MODEL_TOKENS)profile.apiLimits[field]=input.apiLimits[field]}
  if(input.apiKey!==undefined && (typeof input.apiKey!=='string'||input.apiKey.length>8192||/[\r\n]/.test(input.apiKey))) throw Error('API Key 格式无效。')
  profile.systemPolicy=boundSystemPolicy({...profile,systemPolicy:input.systemPolicy})
  return profile
}

function normalizedProvider(input) {
  if(!input||!idPattern.test(input.id))throw Error('供应商标识无效')
  const url=new URL(String(input.baseUrl??'')),name=String(input.name??'').trim()
  if(!name||name.length>128)throw Error('供应商名称须为1至128个字符')
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw Error('请输入不含凭据和查询参数的HTTP模型地址')
  if(input.apiKey!==undefined&&(typeof input.apiKey!=='string'||input.apiKey.length>8192||/[\r\n]/.test(input.apiKey)))throw Error('API Key格式无效')
  const protocol=input.protocol??'chat-completion'
  if(!['chat-completion','text-completion'].includes(protocol))throw Error('请选择有效的接口协议')
  return {id:input.id,name,baseUrl:url.href.replace(/\/$/,''),protocol}
}

export const connectionCapabilities=profile=>({supported:['temperature','top_p','max_tokens','frequency_penalty','presence_penalty','stop',...(profile.logitBiasSupported?['logit_bias']:[])]})
export function createConnectionService(options) {
  if(!options?.home || !isAbsolute(options.home)) throw Error('模型配置需要宿主的独立用户目录。')
  const home=resolve(options.home), dir=join(home,'novel-workshop'), path=join(dir,'connections.json'), keyPath=join(dir,'credentials.json')
  const pending=new Map()
  const document=()=>upgradeProviderRecords(readJson(path,{version:1,revision:0,profiles:[],defaults:{},works:{},generalGenerationRules:DEFAULT_GENERAL_GENERATION_RULES,skills:[]}))
  const provider=()=>typeof options.credentials==='function'?options.credentials():options.credentials
  const ref=id=>`NOVEL_WORKSHOP_${id.replace(/-/g,'_').toUpperCase()}_API_KEY`
  const privateDir=()=>{
    if(existsSync(dir)&&lstatSync(dir).isSymbolicLink()) throw Error('模型配置目录不能是链接。')
    mkdirSync(dir,{recursive:true,mode:0o700})
    if(process.platform!=='win32')chmodSync(dir,0o700)
  }
  async function key(id) { const p=provider(); return p ? (await p.resolve(ref(id)))?.value : readJson(keyPath,{})[id] }
  async function keyInfo(id) { const p=provider(); return p ? await p.describe(ref(id)) : {configured:!!(await key(id)),writable:true,source:'plugin-private-file'} }
  async function setKey(id,value) {
    const p=provider()
    if(p) {
      const result=await (value===null ? p.unset(ref(id)) : p.set(ref(id),value))
      if(result?.ok===false)throw Error('凭据服务拒绝写入。')
      return result
    }
    const values=readJson(keyPath,{})
    if(value===null) delete values[id]; else values[id]=value
    atomicWriteJson(keyPath,values)
    if(process.platform!=='win32') chmodSync(keyPath,0o600)
  }
  async function view(doc) {
    const providers=await Promise.all(doc.providers.map(async p=>{const info=await keyInfo(p.credentialId);return {...p,keyConfigured:info.configured===true,keyWritable:info.writable!==false}}))
    const profiles=doc.profiles.map(p=>{const supplier=providers.find(item=>item.id===p.providerId);return {...p,systemPolicy:boundSystemPolicy(p),providerName:supplier?.name,keyConfigured:supplier?.keyConfigured===true,keyWritable:supplier?.keyWritable!==false}})
    const generalGenerationRules=doc.generalGenerationRules??DEFAULT_GENERAL_GENERATION_RULES
    const entries=doc.generalGenerationRuleEntries
    const generalGenerationRuleEntries=Array.isArray(entries)&&entries.every(entry=>typeof entry==='string')&&entries.join('\n\n')===generalGenerationRules?entries:[generalGenerationRules]
    return {ok:true,revision:doc.revision,useSessionApi:doc.useSessionApi===true,providers,profiles,defaults:doc.defaults,works:doc.works,generalGenerationRules,generalGenerationRuleEntries,defaultGeneralGenerationRules:DEFAULT_GENERAL_GENERATION_RULES,skills:Array.isArray(doc.skills)?doc.skills:[],credentialStorage:provider()?'host':'plugin-private-file'}
  }
  const service={home,
    async read(){try{return await view(document())}catch{return fail('CONNECTION_READ_FAILED','模型配置读取失败，请检查宿主用户目录和凭据服务。')}},
    async save(input) {
      try {
        const profile=input?.profile ? normalized(input.profile) : null
        if(input?.useSessionApi!==undefined&&typeof input.useSessionApi!=='boolean')throw Error('沿用会话 API 必须为布尔值。')
        if(input?.generalGenerationRules!==undefined&&(typeof input.generalGenerationRules!=='string'||input.generalGenerationRules.length>MAX_GENERAL_RULES_LENGTH))throw Error('通用规则须为不超过32000字符的文本。')
        const rules=input?.generalGenerationRuleEntries===undefined?null:normalizeRuleEntries(input.generalGenerationRuleEntries)
        if(input?.skills!==undefined){
          if(!Array.isArray(input.skills)||input.skills.length>128)throw Error('技能列表无效。')
          const ids=new Set()
          for(const skill of input.skills){
            if(!skill||typeof skill!=='object'||!idPattern.test(String(skill.id??''))||ids.has(skill.id))throw Error('技能 ID 无效或重复。')
            ids.add(skill.id)
            if(typeof skill.name!=='string'||!skill.name.trim()||skill.name.length>128||typeof skill.content!=='string'||skill.content.length>32000)throw Error('技能名称或内容无效。')
            if(skill.enabled!==undefined&&typeof skill.enabled!=='boolean')throw Error('技能启用状态无效。')
          }
        }
        privateDir()
        return await withFileLock(path,{timeout:0},async()=>{
          const doc=document()
          if(input?.revision!==doc.revision) return fail('CONNECTION_STALE','配置已变化，请重新读取后保存。')
          const next=structuredClone(doc)
          if(input.useSessionApi!==undefined)next.useSessionApi=input.useSessionApi
          if(rules){
            next.generalGenerationRuleEntries=rules.entries
            next.generalGenerationRules=rules.text
          }else if(input.generalGenerationRules!==undefined){
            next.generalGenerationRules=input.generalGenerationRules
            delete next.generalGenerationRuleEntries
          }
          if(input.skills!==undefined)next.skills=input.skills.map(skill=>({id:skill.id,name:skill.name.trim(),content:skill.content,enabled:skill.enabled!==false}))
          const changes=new Map(),applied=[]
          if(profile) {
            const existing=next.profiles.find(p=>p.id===profile.id)
            let supplier=next.providers.find(p=>p.id===existing?.providerId)
            if(!supplier){supplier={id:profile.id,name:profile.name,baseUrl:profile.baseUrl,credentialId:profile.id};if(next.providers.some(p=>p.id===supplier.id))throw Error('供应商标识已存在');next.providers.push(supplier)}
            supplier.baseUrl=profile.baseUrl;supplier.protocol=profile.protocol
            for(const p of next.profiles)if(p.providerId===supplier.id){p.baseUrl=supplier.baseUrl;p.protocol=supplier.protocol}
            next.profiles=next.profiles.filter(p=>p.id!==profile.id)
            next.profiles.push({...profile,providerId:supplier.id,credentialId:supplier.credentialId})
            if(input.profile.clearKey===true)changes.set(supplier.credentialId,null)
            else if(input.profile.apiKey?.trim())changes.set(supplier.credentialId,input.profile.apiKey.trim())
          }
          if(input.provider) {
            const old=next.providers.find(p=>p.id===input.provider.id),value=normalizedProvider({...input.provider,protocol:input.provider.protocol??old?.protocol})
            if(!old&&next.providers.some(p=>p.credentialId===value.id))throw Error('供应商凭据标识已存在')
            const supplier={...value,credentialId:old?.credentialId??value.id}
            if(!Array.isArray(input.provider.models)||input.provider.models.length>MAX_CONFIGURED_MODELS)throw Error('模型列表无效')
            const models=input.provider.models.map(model=>({...normalized({...model,baseUrl:supplier.baseUrl,protocol:supplier.protocol}),providerId:supplier.id,credentialId:supplier.credentialId}))
            const owned=new Set(next.profiles.filter(p=>p.providerId!==supplier.id).map(p=>p.id)),ids=new Set(),names=new Set()
            for(const model of models){if(owned.has(model.id)||ids.has(model.id)||names.has(model.model))throw Error('模型标识重复或已属于其他供应商');ids.add(model.id);names.add(model.model)}
            next.providers=next.providers.filter(p=>p.id!==supplier.id);next.providers.push(supplier)
            next.profiles=next.profiles.filter(p=>p.providerId!==supplier.id);next.profiles.push(...models)
            if(input.provider.clearKey===true)changes.set(supplier.credentialId,null)
            else if(input.provider.apiKey?.trim())changes.set(supplier.credentialId,input.provider.apiKey.trim())
          }
          // An encrypted key may follow a path change, never a different server.
          for(const supplier of next.providers){
            const old=doc.providers.find(p=>p.id===supplier.id)
            if(old&&!changes.has(old.credentialId)&&!sameOrigin(old.baseUrl,supplier.baseUrl)&&(await keyInfo(old.credentialId)).configured)
              return fail('MODEL_NOT_CONFIGURED','供应商地址已变化，请重新填写 API Key 或勾选清除密钥。')
          }
          if(input.deleteProviderId) {
            const supplier=next.providers.find(p=>p.id===input.deleteProviderId)
            if(!supplier)throw Error('供应商不存在')
            next.providers=next.providers.filter(p=>p.id!==supplier.id)
            next.profiles=next.profiles.filter(p=>p.providerId!==supplier.id)
            changes.set(supplier.credentialId,null)
          }
          if(input.deleteId) {
            if(!idPattern.test(input.deleteId)) throw Error('连接 ID 无效。')
            next.profiles=next.profiles.filter(p=>p.id!==input.deleteId)
            const old=doc.profiles.find(p=>p.id===input.deleteId)
            if(old&&!next.profiles.some(p=>p.providerId===old.providerId)){next.providers=next.providers.filter(p=>p.id!==old.providerId);changes.set(old.credentialId,null)}
          }
          if(input.defaults) next.defaults={...next.defaults,...input.defaults}
          if(input.workBinding) {
            const {root,taskType,connectionId}=input.workBinding
            if(!isAbsolute(root??'')||!tasks.includes(taskType)) throw Error('作品任务绑定无效。')
            next.works[resolve(root)]={...next.works[resolve(root)],[taskType]:connectionId}
          }
          const known=new Set(next.profiles.map(p=>p.id))
          const removed=doc.profiles.filter(p=>!known.has(p.id)).map(p=>p.id)
          const affected=removedModelReferences(next,removed)
          if(affected.length&&!input.confirmRemoval&&!input.deleteId)return {...fail('MODELS_IN_USE','待移除模型仍被创作用途引用，请确认清空相关用途后再保存'),references:affected}
          if(removed.length){for(const k of Object.keys(next.defaults))if(removed.includes(next.defaults[k]))delete next.defaults[k];for(const w of Object.values(next.works))for(const k of Object.keys(w))if(removed.includes(w[k]))delete w[k]}
          for(const [k,id] of Object.entries(next.defaults)) if(!['global',...tasks].includes(k)|| (id!==''&&!known.has(id))) throw Error('默认连接引用无效。')
          for(const w of Object.values(next.works)) for(const [k,id] of Object.entries(w)) if(!tasks.includes(k)||(id!==''&&!known.has(id))) throw Error('作品连接引用无效。')
          next.revision++
          if(next.profiles.length>MAX_CONFIGURED_MODELS||next.providers.length>128||Buffer.byteLength(JSON.stringify(next))>1024*1024)throw Error('模型配置超过存储上限。')
          let published=false
          try {
            for(const [id,value] of changes){const previous=await key(id);await setKey(id,value);applied.push({id,previous})}
            atomicWriteJson(path,next);published=true
            return await view(next)
          }catch(error){
            if(published)atomicWriteJson(path,doc)
            for(const {id,previous} of applied.reverse())await setKey(id,previous||null)
            throw error
          }
        })
      } catch { return fail('CONNECTION_SAVE_FAILED','模型配置保存失败，请检查名称、地址、模型参数及配置权限') }
    },
    async resolve(input={}, { source } = {}) {
      try {
        const doc=document(), task=tasks.includes(input.taskType)?input.taskType:'setting'
        const generalGenerationRules=doc.generalGenerationRules??DEFAULT_GENERAL_GENERATION_RULES
        const skills=Array.isArray(doc.skills)?doc.skills:[]
        if(input.frozenProfile?.source==='session'||!input.frozenProfile&&(source==='session'||source!=='saved'&&doc.useSessionApi===true)){
          const result=await resolveSessionConnection({host:typeof options.host==='function'?options.host():options.host,sessionId:input.sessionId,revision:doc.revision,frozenProfile:input.frozenProfile})
          if(result.ok){result.profile={...result.profile,generalGenerationRules,skills};result.adapter.workshopConnection={...result.adapter.workshopConnection,generalGenerationRules,skills}}
          return result
        }
        const selected=input.connectionId || doc.works[resolve(input.root||home)]?.[task] || doc.defaults[task] || doc.defaults.global
        if(!selected) return fail('MODEL_NOT_CONFIGURED','请在设置中创建模型连接并选择默认连接。')
        const selectedProfile=input.frozenProfile??doc.profiles.find(p=>p.id===selected)
        if(!selectedProfile) return fail('CONNECTION_MISSING','所选模型连接已不存在，请重新选择。')
        const profile={...selectedProfile,systemPolicy:boundSystemPolicy(selectedProfile)}
        const credentialId=profile.credentialId??profile.id
        if(input.frozenProfile){
          const owner=doc.providers.find(p=>p.credentialId===credentialId)
          if(!owner||!sameOrigin(owner.baseUrl,profile.baseUrl))return fail('CONNECTION_MISSING','原任务的供应商已移除或地址已变化，请按当前配置重新开始任务。')
        }
        const secret=await key(credentialId)
        if(!secret) return fail('MODEL_NOT_CONFIGURED','该连接尚未配置 API Key，请在设置中填写。')
        const capabilities=connectionCapabilities(profile)
        const adapter=(options.adapterFactory??(value=>new OpenAICompatibleAdapter(value)))({...profile,...(input.noRetries?{maxRetries:0}:{}),apiKey:secret,capabilities},input)
        adapter.workshopConnection={...profile,revision:doc.revision,generalGenerationRules,skills}
        return {ok:true,profile:{...profile,capabilities,generalGenerationRules,skills},revision:doc.revision,adapter}
      } catch {return fail('MODEL_NOT_CONFIGURED','模型连接或凭据读取失败，请检查设置。')}
    },
    async resolveProviderDraft(input) {
      const saved=document().providers.find(p=>p.id===input.provider?.id),supplier=normalizedProvider({...input.provider,protocol:input.provider?.protocol??saved?.protocol??input.model?.protocol})
      const reuse=saved&&sameOrigin(saved.baseUrl,supplier.baseUrl)
      const apiKey=input.provider.clearKey?'':input.provider.apiKey?.trim()||(reuse?await key(saved.credentialId):'')
      if(!apiKey&&saved&&!reuse)throw Object.assign(Error('供应商地址已变化，请填写新地址的 API Key'),{code:'MODEL_NOT_CONFIGURED'})
      if(!apiKey)throw Object.assign(Error('请填写API Key后再获取或测试模型'),{code:'MODEL_NOT_CONFIGURED'})
      const profile=input.model?normalized({...input.model,baseUrl:supplier.baseUrl,protocol:supplier.protocol}):{baseUrl:supplier.baseUrl,protocol:supplier.protocol}
      return {...profile,apiKey}
    },
    async migrate(input) {
      try {
        const credentials=resolveCredentials(null,{})
        return service.save({revision:input?.revision,profile:{id:'legacy',name:'原模型配置',baseUrl:String(credentials.value('api.base_url')),model:String(credentials.value('api.model')),apiKey:String(credentials.value('api.api_key')),protocol:credentials.get('api.protocol','chat-completion'),textTemplate:JSON.parse(String(credentials.get('api.text_template','{}')))},defaults:{global:'legacy'}})
      } catch {return fail('CONNECTION_MIGRATION_FAILED','旧模型配置不可用，请手动填写模型连接。')}
    },
    async test(input,sessionId) {
      if(pending.has(sessionId)) return fail('CONNECTION_TEST_RUNNING','连接测试正在进行。')
      if(input?.source!==undefined&&!['saved','session'].includes(input.source))return fail('CONNECTION_TEST_SOURCE_INVALID','连接测试来源无效。')
      if(input?.source==='saved'&&!input.connectionId)return fail('CONNECTION_MISSING','请选择需要测试的已保存连接。')
      const resolved=await service.resolve({connectionId:input?.connectionId,sessionId},{source:input?.source})
      if(!resolved.ok) return resolved
      if(pending.has(sessionId)) return fail('CONNECTION_TEST_RUNNING','连接测试正在进行。')
      const token=new CancellationToken(); pending.set(sessionId,token)
      const started=Date.now()
      try {
        const messages=[{role:'user',content:'Reply OK.'}]
        // Reasoning models need room to think before producing the visible probe reply.
        const request=new GenerationRequest({messages,model:resolved.profile.model,max_tokens:Math.min(256,resolved.profile.outputReserve),...streamUsageOption(resolved.profile),...(resolved.profile.protocol==='text-completion'?{prompt:formatTextPrompt(messages,resolved.profile.textTemplate)}:{})})
        let text='',finish=''
        for await(const chunk of resolved.adapter.stream(request,{cancellation:token})){text+=chunk.text??'';if(chunk.finish_reason)finish=chunk.finish_reason}
        if(token.cancelled||finish==='cancelled')return fail('CONNECTION_TEST_CANCELLED','连接测试已停止。')
        if(!text.trim())return fail('CONNECTION_TEST_EMPTY','连接已响应，但没有返回文本。')
        return {ok:true,model:resolved.profile.model,protocol:resolved.profile.protocol,elapsedMs:Date.now()-started}
      } catch(error) {
        const diagnostic=projectModelFailure(error,{source:resolved.source})
        return {ok:false,...diagnostic}
      } finally {pending.delete(sessionId)}
    },
    stop(sessionId){pending.get(sessionId)?.cancel();return {ok:true}},
    dispose(){for(const token of pending.values())token.cancel();pending.clear()},
  }
  return service
}
