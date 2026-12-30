/** Concrete phase artifacts. Paths remain host-owned and use the shared object router. */
import {isStableEntryId,validateStorylineTurns,validateLedgerStatuses} from './phase-editor.js'
export function phaseArtifactEntries({phase,answers,primary,storyBibleDir,bibleRoot,renderer,objectPaths,sourceIds}) {
  const write=(relative,fields,title,id,type,extra={})=>renderer.fieldWriteEntry({storyBibleDir,relative,fields,title,bibleRoot,
    identity:[`id: ${id}`,`type: ${type}`,'status: draft','source:','depends_on: []'],extra:{phase,source_ids:sourceIds,...extra}})
  const identifier=value=>{const id=String(value??'').trim();if(!isStableEntryId(id))throw Error('条目需要不含路径的有效稳定编号。');return id}
  const routed=(type,id,fields,title)=>{const relative=objectPaths.objectPath(type,{scope:'global',objectId:id});if(!relative)throw Error('无法确定对象落点。');return write(relative,fields,title,id,type,{object_type:type,object_id:id,scope:'global'})}
  const entries=[...primary]
  if(phase==='P0')entries.push(write('_meta/篇幅规划.md',{篇幅假设:answers.篇幅假设},'篇幅规划','SB-LENGTH-PLAN','length-plan'))
  const promises=Array.isArray(answers.读者承诺)&&answers.读者承诺.length?answers.读者承诺:answers.承诺内容?.trim()?[Object.fromEntries(['promise_id','承诺内容','建立位置','兑现窗口','兑现证据','关联剧情线'].map(k=>[k,answers[k]??'']))]:[]
  if(phase==='P1')for(const row of promises){
    if(typeof row!=='object')break
    const id=identifier(row.promise_id)
    if(!row.承诺内容?.trim())throw Error('每条读者承诺需要填写承诺内容。')
    entries.push(write(`plot/reader-promises/${id}.md`,{...row,promise_status:'active'},row.承诺内容,id,'reader-promise'))
  }
  if(phase==='P2'){
    const characters=Array.isArray(answers.核心角色)&&answers.核心角色.length?answers.核心角色:answers.主角姓名?.trim()?[{姓名:answers.主角姓名,稳定ID:answers['主角稳定 ID'],欲望:answers.主角欲望,缺口:answers.主角缺口,对手与反制:answers.对手与反制,失败代价:answers.失败代价,成功代价:answers.成功代价}]:[]
    if(characters.length){
      entries.length=0
      characters.forEach((row,index)=>{
        const id=identifier(row.稳定ID)
        if(!row.姓名?.trim())throw Error('每个核心角色需要填写姓名。')
        const [objectId,relative]=objectPaths.volumeObjectPath('character',{volume:'volume-01',entityId:id})
        if(!relative)throw Error('角色稳定编号无法确定卷内落点。')
        entries.push(write(relative,{...(index===0?answers:{}),...row,name:row.姓名,entity_id:objectId.replace(/-V\d+$/,''),欲望:row.欲望,缺口:row.缺口},row.姓名,objectId,'character',{object_type:'character',object_id:objectId,scope:'volume',volume:'volume-01'}))
      })
    }
    entries.push(write('plot/冲突博弈卡.md',{对手与反制:answers.对手与反制,失败代价:answers.失败代价,成功代价:answers.成功代价},'冲突博弈','ARC-CONFLICT-ENGINE','conflict-ledger'))
  }
  if(phase==='P3'){
    for(const row of Array.isArray(answers.世界规则)?answers.世界规则:[]){const id=identifier(row.编号);if(!row.内容?.trim())throw Error('世界规则条目需要填写内容。');entries.push(routed('world-domain',id,row,row.内容))}
    for(const row of Array.isArray(answers.势力条目)?answers.势力条目:[]){const id=identifier(row.编号);if(!row.姓名?.trim())throw Error('势力条目需要填写姓名。');entries.push(routed('faction',id,{...row,name:row.姓名},row.姓名))}
  }
  if(phase==='P4'){
    const groups=new Map()
    for(const row of validateStorylineTurns(answers.主线转折)){const id=identifier(row.剧情线编号);if(!groups.has(id))groups.set(id,[]);groups.get(id).push(row)}
    for(const[id,rows]of groups)entries.push(routed('plot-arc',id,{主线转折:rows,结局方向:answers.结局方向},rows[0].剧情线))
  }
  if(phase==='P5'){
    validateLedgerStatuses(answers)
    const kinds=[['谜团清单','谜团账本','mystery-ledger','mystery_id'],['伏笔清单','伏笔账本','foreshadowing-ledger','foreshadowing_id'],['升级与资源账本','升级与资源账本','progression-ledger','progression_id'],['冲突账本','冲突博弈卡','conflict-ledger','conflict_id']]
    for(const[key,title,type,idField]of kinds){
      if(key!=='冲突账本')entries.push(write(`plot/${title}.md`,{[key]:answers[key]},title,`SB-${idField.toUpperCase()}`,'plot-tracking'))
      for(const row of Array.isArray(answers[key])?answers[key]:[]){const id=identifier(row.编号);if(!row.内容?.trim())throw Error(`${title}条目需要填写内容。`);const fields={...row,[idField]:id};if(type==='foreshadowing-ledger')fields.foreshadowing_status=row.状态;else fields.ledger_status=row.状态;delete fields.状态;entries.push(write(`plot/${type}/${id}.md`,fields,row.内容,id,type))}
    }
  }
  return entries
}
