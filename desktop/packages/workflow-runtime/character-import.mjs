import {existsSync,readFileSync,statSync,readdirSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {canonicalJson} from '../novel-domain/legacy/src/lib/json.js'
import {atomicWriteJson} from '../novel-domain/legacy/src/lib/fsx.js'
import {resolveProjectPathWithin} from '../novel-domain/legacy/src/lib/paths.js'
import {loadTavernCardBytes,normalizeCard} from '../novel-domain/legacy/src/story-bible/character-cards-decode.js'

const hash=value=>createHash('sha256').update(value).digest('hex')
const indexPath='.novel-workshop/character-imports/index.json'
function sourcePreview(card){
  return {name:card.name,description:card.description,personality:card.personality,scenario:card.scenario,
    firstMessage:card.first_mes,creatorNotes:card.creator_notes,example:card.mes_example,tags:card.tags,
    greetings:card.alternate_greetings}
}
const fail=(code,message)=>Object.assign(Error(message),{code})
export function createCharacterImportService({files}){
  const reviews=new Map(),cache=new Map()
  const path=(root,mode='read')=>{const value=resolveProjectPathWithin(root,indexPath,mode);if(!value.ok)throw Error(value.reason);return value.absolute}
  const save=(root,index)=>atomicWriteJson(path(root,'write'),index)
  const summary=source=>{const raw=JSON.parse(source.text),card=normalizeCard(raw);return {sourceId:source.id,name:source.name,characterName:card.name,hash:source.hash,contentHash:hash(canonicalJson(raw)),hasEmbeddedWorldbook:!!card.character_book,createdAt:source.createdAt,aliases:[source.name],variants:[source.id]}}
  function index(root){
    const file=path(root),result=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{version:1,sources:[]}
    const directory=resolveProjectPathWithin(root,'.novel-workshop/sources','read');if(!directory.ok)throw Error(directory.reason)
    const known=new Set(result.sources.flatMap(source=>source.variants)),names=existsSync(directory.absolute)?readdirSync(directory.absolute):[]
    let changed=false
    // Recover an original saved before an interrupted index update, without
    // repeatedly loading every existing PNG/Base64 provenance record.
    for(const name of names.filter(name=>/^[a-f0-9]{64}\.json$/.test(name)&&!known.has(name.slice(0,-5)))){
      const stored=files.read(root,name.slice(0,-5));if(stored.kind!=='character')continue
      const item=summary(stored),same=result.sources.find(source=>source.contentHash===item.contentHash)
      if(same){same.aliases=[...new Set([...same.aliases,...item.aliases])];same.variants.push(item.sourceId)}else result.sources.push(item)
      changed=true
    }
    if(changed)save(root,result)
    return result
  }
  return {
    preview(root,input){
      const preview=files.preview(root,{...input,kind:'character'},'dragon-desktop')
      if(!preview.ok)throw fail(preview.code,String(preview.reason).replaceAll('酒馆角色卡','角色卡'))
      const bytes=input.base64!==undefined?Buffer.from(input.base64,'base64'):Buffer.from(input.text,'utf8'),raw=loadTavernCardBytes(bytes,input.name),card=normalizeCard(raw)
      const contentHash=hash(canonicalJson(raw)),existing=index(root).sources.find(source=>source.contentHash===contentHash)
      for(const [id,review]of reviews)if(review.expiresAt<Date.now())reviews.delete(id)
      reviews.set(preview.reviewId,{root,contentHash,expiresAt:preview.expiresAt,existingSourceId:existing?.sourceId,name:input.name})
      return {...preview,existingSourceId:existing?.sourceId,sourcePreview:sourcePreview(card),textPreview:JSON.stringify(raw,null,2)}
    },
    commit(root,input){
      const review=reviews.get(input.reviewId)
      if(!review||review.root!==root||review.expiresAt<Date.now())throw fail('FILE_REVIEW_EXPIRED','来源预览已过期，请重新选择文件')
      // No target volume is passed. Saving a source can never publish a character.
      if(review.result&&review.includeWorldbook!==(input.includeWorldbook===true))throw fail('FILE_IMPORT_OPTIONS_CHANGED','来源已保存，请重新预览文件后调整世界书选项')
      const result=review.result??files.commit(root,{reviewId:input.reviewId,includeWorldbook:input.includeWorldbook===true},'dragon-desktop')
      if(!result.ok)throw fail(result.code,result.reason)
      review.result=result;review.includeWorldbook=input.includeWorldbook===true
      const doc=index(root);let source=doc.sources.find(source=>source.contentHash===review.contentHash)
      const reused=!!review.existingSourceId||!!source&&source.sourceId!==result.sourceId
      if(source){source.aliases=[...new Set([...source.aliases,review.name])];source.variants=[...new Set([...source.variants,result.sourceId])]}
      else{source=summary(files.read(root,result.sourceId));doc.sources.push(source)}
      save(root,doc);reviews.delete(input.reviewId)
      return {...result,sourceId:source.sourceId,storedSourceId:result.sourceId,reused,source}
    },
    list(root){return {ok:true,sources:index(root).sources}},
    read(root,id){
      const source=files.read(root,id);if(source.kind!=='character')throw Error('请选择角色卡来源')
      const card=normalizeCard(JSON.parse(source.text))
      return {id:source.id,name:source.name,hash:source.hash,sourcePreview:sourcePreview(card),text:source.text}
    },
    materialize(root,id,expectedHash){
      // Cache only decoded JSON, keyed by both version and file metadata. Artwork
      // and original Base64 never enter a job, a checkpoint or a model request.
      const location=resolveProjectPathWithin(root,`.novel-workshop/sources/${id}.json`,'read');if(!location.ok||!/^[a-f0-9]{64}$/.test(id))throw Error('来源标识无效')
      const info=statSync(location.absolute),key=canonicalJson([root,id,expectedHash,info.size,info.mtimeMs,info.ctimeMs])
      if(cache.has(key))return cache.get(key)
      const source=files.read(root,id)
      if(source.kind!=='character'||expectedHash&&source.hash!==expectedHash)throw fail('CHARACTER_SOURCE_STALE','角色来源版本已变化，请重新选择来源')
      const raw=JSON.parse(source.text)
      // Embedded binary assets are retained in the original source, not sent as prose.
      const clean=value=>Array.isArray(value)?value.map(clean):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([key,v])=>!['originalBase64','base64'].includes(key)&&!(typeof v==='string'&&/^data:[^;]+;base64,/.test(v))).map(([key,v])=>[key,clean(v)])):value
      const material={id:source.id,kind:'character',name:source.name,hash:source.hash,text:JSON.stringify(clean(raw))}
      if(Buffer.byteLength(material.text)<2*1024*1024){if(cache.size>=4)cache.delete(cache.keys().next().value);cache.set(key,material)}
      return material
    },
    dispose(){reviews.clear();cache.clear()}
  }
}
