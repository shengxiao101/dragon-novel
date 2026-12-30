import {randomBytes} from 'node:crypto'
import {createRevision} from '../novel-domain/legacy/src/compat/preset-revision.js'
import {MAX_PRESET_BYTES,parsePreset,editRevision} from './preset-editing.mjs'

const scopes=['project','setting','prose','review']
// Valid JSON can double in size when escaped inside the archive. Reserve
// room per slot for its name, version, digest, binding and container fields.
export const MAX_PRESET_ARCHIVE_BYTES=scopes.length*(2*MAX_PRESET_BYTES+4096)
const newId=()=>'p-'+randomBytes(8).toString('hex')
const stale=()=>Object.assign(Error('预设版本或绑定已变化，请刷新后再操作'),{code:'PRESET_STALE'})
const validVersion=n=>Number.isSafeInteger(n)&&n>0
function nameOf(name){
  if(typeof name!=='string'||!name.trim()||name.length>255||/[\\/\x00-\x1f]/.test(name))throw Error('预设名称无效')
  return name.trim()
}

// A single desktop database owns all mutable links and immutable revisions.
// The compiler receives only a resolved snapshot, never the database or a path.
export function createPresetLibrary({db,works,checkProject,canDelete}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS global_presets(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,origin TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS preset_versions(
      id TEXT NOT NULL REFERENCES global_presets(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,hash TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(id,revision));
    CREATE TABLE IF NOT EXISTS project_preset_links(
      project TEXT NOT NULL,slot TEXT NOT NULL,id TEXT NOT NULL REFERENCES global_presets(id) ON DELETE CASCADE,
      pin INTEGER,PRIMARY KEY(project,slot),FOREIGN KEY(id,pin) REFERENCES preset_versions(id,revision));
    CREATE INDEX IF NOT EXISTS preset_links_by_id ON project_preset_links(id);
  `)
  function transaction(fn){
    db.exec('SAVEPOINT preset_change')
    try{const result=fn();db.exec('RELEASE preset_change');return result}
    catch(error){db.exec('ROLLBACK TO preset_change; RELEASE preset_change');throw error}
  }
  const versions=id=>db.prepare('SELECT revision FROM preset_versions WHERE id=? ORDER BY revision').all(id).map(r=>r.revision)
  function read(id,revision=null){
    if(typeof id!=='string'||(revision!==null&&!validVersion(revision)))throw Error('预设或版本无效')
    const row=revision===null
      ?db.prepare('SELECT record FROM preset_versions WHERE id=? ORDER BY revision DESC LIMIT 1').get(id)
      :db.prepare('SELECT record FROM preset_versions WHERE id=? AND revision=?').get(id,revision)
    if(!row)throw Error('所选预设或版本不存在')
    return JSON.parse(row.record)
  }
  function append(record){
    db.prepare('INSERT INTO preset_versions(id,revision,hash,record) VALUES(?,?,?,?)').run(record.id,record.revision,record.rawHash,JSON.stringify(record))
  }
  function create(name,records,id=newId(),origin=id){
    const taken=db.prepare('SELECT 1 FROM global_presets WHERE name=?')
    const base=name.replace(/\.json$/i,'').slice(0,230)
    let title=name
    for(let n=2;taken.get(title);n++)title=base+' ('+n+').json'
    db.prepare('INSERT INTO global_presets(id,name,origin) VALUES(?,?,?)').run(id,title,origin)
    for(const record of records)append({...record,id,sourceName:title})
    return {id,sourceName:title}
  }
  const links=project=>db.prepare('SELECT slot,id,pin FROM project_preset_links WHERE project=?').all(project)
  function bindings(project){
    const data={project:'',tasks:{},pins:{}}
    for(const {slot,id,pin} of project?links(project):[]){
      if(slot==='project')data.project=id
      else data.tasks[slot]=id
      if(pin!==null)data.pins[slot]=pin
    }
    return data
  }
  function setLink(project,slot,id,pin=null){
    if(!scopes.includes(slot)||typeof id!=='string')throw Error('预设绑定范围无效')
    if(!id){db.prepare('DELETE FROM project_preset_links WHERE project=? AND slot=?').run(project,slot);return}
    const available=versions(id)
    if(!available.length||pin!==null&&!available.includes(pin))throw Error('所选预设或版本不存在')
    db.prepare('INSERT INTO project_preset_links(project,slot,id,pin) VALUES(?,?,?,?) ON CONFLICT(project,slot) DO UPDATE SET id=excluded.id,pin=excluded.pin').run(project,slot,id,pin)
  }
  function resolve(project,task,override){
    const slots=links(project)
    const link=override?{slot:'override',id:override,pin:null}:slots.find(s=>s.slot===task)??slots.find(s=>s.slot==='project')??
      (task==='review'?slots.find(s=>s.slot==='prose'):null)
    if(!link)return {presetId:'',revision:null,scope:'none',sourceName:''}
    const info=db.prepare('SELECT name,revision AS latest FROM global_presets JOIN preset_versions USING(id) WHERE id=? ORDER BY revision DESC LIMIT 1').get(link.id)
    if(!info)throw Error('所选预设已不存在')
    return {presetId:link.id,sourceName:info.name,revision:link.pin??info.latest,mode:link.pin===null?'latest':'pinned',
      scope:link.slot==='project'||link.slot==='override'?link.slot:'task',
      ...(link.slot==='prose'&&task==='review'?{inheritedFrom:'prose'}:{})}
  }
  function users(id){
    return db.prepare('SELECT DISTINCT project FROM project_preset_links WHERE id=? ORDER BY project').all(id).map(r=>r.project)
  }
  function list({projectId}){
    if(projectId)checkProject(projectId)
    const titles=new Map(works().map(w=>[w.id,w.title]))
    const presets=db.prepare('SELECT id,name FROM global_presets ORDER BY rowid DESC').all().map(({id,name})=>{
      const revisions=versions(id),projects=users(id).map(id=>({id,title:titles.get(id)??'未命名作品'}))
      return {id,sourceName:name,latestRevision:revisions.at(-1),revisions,projects}
    })
    const effective=projectId?Object.fromEntries(scopes.map(slot=>[slot,resolve(projectId,slot)])):{}
    return {presets,bindings:bindings(projectId),effective}
  }
  function importPreset({projectId,name,text,bind}){
    if(projectId)checkProject(projectId)
    parsePreset(text)
    const revision=createRevision({sourceName:nameOf(name),rawText:text})
    return transaction(()=>{
      const existing=db.prepare('SELECT id,name FROM global_presets JOIN preset_versions v USING(id) WHERE name=? AND hash=? AND revision=(SELECT max(revision) FROM preset_versions WHERE id=v.id)').get(revision.sourceName,revision.rawHash)
      const preset=existing?{id:existing.id,sourceName:existing.name}:create(revision.sourceName,[revision])
      const bound=!!projectId&&(bind===true||bind!==false&&!bindings(projectId).project)
      if(bound)setLink(projectId,'project',preset.id)
      return {...preset,bound,reused:!!existing}
    })
  }
  function bind({projectId,scope='project',taskType,presetId,revision}){
    checkProject(projectId)
    if(scope!=='project'&&(scope!=='task'||!scopes.slice(1).includes(taskType)))throw Error('预设用途无效')
    setLink(projectId,scope==='project'?'project':taskType,presetId,revision)
    return {ok:true,...bindings(projectId)}
  }
  function save(input){
    const previous=read(input.presetId)
    const record=editRevision(previous,input)
    if(record!==previous)append(record)
    return {ok:true,id:record.id,revision:record.revision,unchanged:record===previous}
  }
  function copy({presetId,revision,name}){
    const source=read(presetId,revision)
    const title=nameOf(name??source.sourceName.replace(/\.json$/i,'').slice(0,230)+' 副本.json')
    return transaction(()=>create(title,[createRevision({sourceName:title,rawText:source.rawText,rawFormat:source.sourceFormat})]))
  }
  function remove({presetId,expectedRevision,expectedProjects}){
    const affected=users(presetId)
    if(versions(presetId).at(-1)!==expectedRevision||!validVersion(expectedRevision)||
      expectedProjects&&JSON.stringify(affected)!==JSON.stringify(expectedProjects))throw stale()
    for(const project of affected)canDelete(project)
    return transaction(()=>{
      for(const table of ['project_preset_links','preset_versions','global_presets'])db.prepare('DELETE FROM '+table+' WHERE id=?').run(presetId)
      return {ok:true,id:presetId,deleted:true}
    })
  }

  // Capture only the versions actually referenced at backup time. An import
  // cannot advance an existing preset or change any other book's bindings.
  function archive(project){
    const records=new Map(),slots=[]
    for(const {slot,id,pin} of links(project)){
      const {sourceName,revision,rawText,rawHash}=read(id,pin)
      records.set(id+':'+revision,{id,sourceName,revision,rawText,rawHash})
      slots.push({slot,id,revision,follow:pin===null})
    }
    return {version:1,records:[...records.values()],slots}
  }
  function restore(project,data,commit){
    if(!data)return commit()
    if(data.version!==1||!Array.isArray(data.records)||!Array.isArray(data.slots)||data.records.length>scopes.length||data.slots.length>scopes.length)throw Error('预设备份格式无效')
    return transaction(()=>{
      const groups=new Map(),used=new Set(),targets=new Set()
      for(const {id,revision,sourceName,rawText,rawHash} of data.records){
        if(!/^p-[a-f0-9]{16}$/.test(id)||!validVersion(revision))throw Error('预设备份版本无效')
        parsePreset(rawText)
        const record=createRevision({sourceName:nameOf(sourceName),rawText,revision})
        if(record.rawHash!==rawHash)throw Error('预设备份内容校验失败')
        if(!groups.has(id))groups.set(id,[])
        groups.get(id).push(record)
      }
      for(const [id,records] of groups){
        const name=records[0].sourceName
        if(records.some(r=>r.sourceName!==name))throw Error('预设备份名称不一致')
        const matches=key=>records.every(r=>db.prepare('SELECT 1 FROM preset_versions WHERE id=? AND revision=? AND hash=?').get(key,r.revision,r.rawHash))
        // Identical text alone cannot identify a preset: an intentional copy
        // must retain its own future edits even on a freshly restored device.
        const candidates=db.prepare('SELECT id FROM global_presets WHERE id=? OR origin=? OR name=? ORDER BY id=? DESC,origin=? DESC').all(id,id,name,id,id)
        const local=candidates.find(row=>!targets.has(row.id)&&matches(row.id))
        const target=local?.id??create(name,records,versions(id).length?newId():id,id).id
        targets.add(target)
        for(const r of records){
          const references=data.slots.filter(s=>s.id===id&&s.revision===r.revision)
          if(!references.length)throw Error('备份包含未绑定的预设')
          for(const {slot,follow} of references){
            if(used.has(slot)||typeof follow!=='boolean')throw Error('预设备份绑定无效')
            used.add(slot)
            const latest=versions(target).at(-1)
            setLink(project,slot,target,follow&&latest===r.revision?null:r.revision)
          }
        }
      }
      if(used.size!==data.slots.length)throw Error('预设备份缺少对应版本')
      return commit()
    })
  }
  return {resolve,read,archive,restore,forget:project=>db.prepare('DELETE FROM project_preset_links WHERE project=?').run(project),
    methods:{'presets.list':list,'presets.import':importPreset,'presets.bind':bind,'presets.save':save,'presets.copy':copy,'presets.delete':remove,
      'presets.read':({presetId,revision})=>{
        const r=read(presetId,revision)
        return {id:r.id,revision:r.revision,sourceName:r.sourceName,sourceFormat:r.sourceFormat,text:r.rawText}
      },
      'presets.export':({presetId,revision})=>read(presetId,revision).rawText}}
}
