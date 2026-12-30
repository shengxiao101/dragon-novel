import {canonicalJson} from '../../vendor/shared/packages/prompt-compiler/src/lib/python-json.js';
import {sha256Text} from '../../vendor/shared/packages/prompt-compiler/src/lib/hashing.js';
import {parseFrontmatter} from '../../vendor/shared/packages/novel-domain/legacy/src/runtime/frontmatter.js';
import {parseCharacter,renderCharacter} from '../../vendor/shared/packages/novel-domain/legacy/src/host/character-schema.js';
const base='.novel-workshop/workflow-v2/';
const bodyOf=text=>text.replace(/^\uFEFF/,'').replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/,'').replace(/^\n+/,'');
const safe=p=>typeof p==='string'&&!/^(?:[\\/]|[A-Za-z]:)/.test(p)&&!p.split(/[\\/]/).some(s=>!s||s==='.'||s==='..');
function hydrate(index,files){
 const cache=new Map();const active=new Set();
 function card(item){
  if(cache.has(item.id))return cache.get(item.id);if(active.has(item.id))throw Error('卡片依赖循环');active.add(item.id);
  if(!safe(item.sourcePath)||typeof files[item.sourcePath]!=='string')throw Error('卡片原件缺失或路径无效');
  const raw=files[item.sourcePath];let content=bodyOf(raw),unitSummary=item.unitSummary,chapters=item.chapters,dependencies=[];const meta=parseFrontmatter(raw);
  if(item.type==='chapter-collection'){
   const starts=[...content.matchAll(/^##\s*第(\d+)章\s*[·.]?\s*([^\r\n]*)\r?\n?/gm)];
   chapters=starts.map((m,i)=>({number:Number(m[1]),title:m[2].trim(),content:content.slice(m.index+m[0].length,starts[i+1]?.index??content.length).trim()}));
   unitSummary=starts.length?content.slice(0,starts[0].index).trim():meta.unit_summary??unitSummary;
   if(!chapters.length&&item.chapterIds?.length){const children=item.chapterIds.map(id=>index.cards.find(c=>c.id===id&&c.type==='chapter')).filter(Boolean).map(card);content=`${unitSummary??content}\n\n${children.map(c=>`## 第${c.number}章 · ${c.title}\n\n${c.content}`).join('\n\n')}`;dependencies=children.map(c=>[c.id,c.version]);}
  }
  const character=item.type==='character'?parseCharacter(content):null;
  let memory={};if(item.type==='unit-memory')memory={status:meta.memory_status??item.status,sourceChapterIds:meta.source_chapter_ids??item.sourceChapterIds,sourceVersions:meta.source_versions??item.sourceVersions};
  const {chapterIds,...withoutChildren}=item;const versionFields=item.type==='unit'?withoutChildren:item;
  const version=sha256Text(`${raw}\n${canonicalJson({...versionFields,...(chapters?.length?{chapters}:{})})}${dependencies.length?'\n'+canonicalJson(dependencies):''}`);
  const result={...item,...memory,content,version,...(unitSummary!==undefined?{unitSummary}:{}),...(item.type==='chapter-collection'?{chapters:chapters??[]}:{}),...(character?{character,characterId:character.characterId,status:character.status,title:character.state.name,availableFrom:character.effectiveFrom}:{})};
  active.delete(item.id);cache.set(item.id,result);return result;
 }
 return {...index,cards:index.cards.map(card)};
}
export function archiveFormat(input){
 if(input.operation==='archive-hydrate')return {project:hydrate(input.project,input.files)};
 if(input.operation!=='archive-files')return null;
 const project=structuredClone(input.project),files={},versions=new Map(),oldVersions=new Map(project.cards.map(c=>[c.id,c.version]));
 const all=input.chapters??[],prose=all.flatMap(c=>c.adopted?[c]:c.formal?[c.formal]:[]).map(p=>({...p,version:sha256Text(p.text)})),drafts=all.filter(c=>!c.adopted).map(c=>({...c,version:sha256Text(c.text)}));
 const proseVersions=new Map(all.flatMap(c=>[...(c.adopted?[c]:c.formal?[c.formal]:[])]).map(c=>[c.id,c.version]));
 const newProseVersions=new Map(prose.map(c=>[c.id,c.version]));
 const index={workflowVersion:2,workflowSchemaVersion:3,volumes:project.volumes,scale:project.scale,phaseCompletions:project.phaseCompletions??{},cards:[]};
 const byId=new Map(project.cards.map(c=>[c.id,c])),active=new Set();
 function materialize(original){
  if(versions.has(original.id))return;if(active.has(original.id))throw Error('准备资料的依赖存在循环');active.add(original.id);
  const c=structuredClone(original);if(c.preparationDependencies)for(const [id,version]of Object.entries(c.preparationDependencies)){const target=byId.get(id);if(target&&oldVersions.get(id)===version){materialize(target);c.preparationDependencies[id]=versions.get(id);}}
  if(c.type==='chapter-collection'&&!c.chapters?.length&&c.chapterIds?.length){c.chapters=c.chapterIds.map(id=>byId.get(id)).filter(Boolean).map(ch=>({number:ch.number,title:ch.title,content:ch.content}));delete c.chapterIds;}
  if(c.type==='unit-memory'&&c.sourceVersions)for(const [id,version]of Object.entries(c.sourceVersions))if(proseVersions.get(id)===version)c.sourceVersions[id]=newProseVersions.get(id);
  const safeId=c.id.replace(/[^\w-]/g,'');c.sourcePath=c.type==='world'?`story-bible/world/${safeId}.md`:c.type==='character'?`story-bible/characters/${c.volume}/${safeId}.md`:c.type==='unit-memory'?`memory/unit-cards/${c.volume}/${String(c.number).padStart(2,'0')}.md`:c.scope==='global'?`story-bible/project/${safeId}.md`:`story-bible/volumes/${c.volume}/${safeId}.md`;
  let content=c.character?renderCharacter(c.character):c.content??'';
  const meta={id:c.id,type:c.type,title:c.title,volume:c.volume??'global',chapter:c.number??''};
  if(c.blueprintSlot)Object.assign(meta,{blueprint_slot:c.blueprintSlot,blueprint_schema_version:c.blueprintSchemaVersion,blueprint_status:c.blueprintStatus,blueprint_authority:c.blueprintAuthority});
  if(c.type==='unit-memory')Object.assign(meta,{memory_status:c.status,source_chapter_ids:c.sourceChapterIds,source_versions:c.sourceVersions});
  if(c.type==='chapter-collection'&&c.chapters?.length){meta.unit_summary=c.unitSummary??c.content;content=`${meta.unit_summary}\n\n${c.chapters.map(ch=>`## 第${ch.number}章 · ${ch.title}\n\n${ch.content}`).join('\n\n')}`;}
  files[c.sourcePath]=`---\n${Object.entries(meta).filter(([,v])=>v!==undefined).map(([k,v])=>`${k}: ${JSON.stringify(v)}`).join('\n')}\n---\n\n${content}`;
  const {content:ignored,version,character,missing,needsReview,snapshots,snapshotDescriptors,dependencyIssues,...stored}=c;
  index.cards.push(stored);const projected=hydrate({cards:[stored]},files).cards[0];versions.set(c.id,projected.version);active.delete(c.id);
 }
 project.cards.forEach(materialize);
 const facts=[];for(const p of prose){p.sourcePath=`main/${String(p.number).padStart(4,'0')}-${p.volume}.md`;p.frontmatter=`---\nid: ${p.id}\nchapter_id: ${p.id}\nvolume: ${p.volume}\nchapter: ${p.number}\nstatus: committed\n---\n`;files[p.sourcePath]=p.frontmatter+p.text;p.fileHash=sha256Text(files[p.sourcePath]);facts.push({chapterId:p.id,volume:p.volume,number:p.number,text:p.text,sourceHash:p.version,summary:p.text.slice(-1600),fields:p.validation?.at(-1)?.review?.facts??[],extraction:'source-text',evidence:{sourcePath:p.sourcePath,hash:p.fileHash}});delete p.formal;}
 files[`${base}project.json`]=JSON.stringify(index,null,2);files[`${base}runtime.json`]=JSON.stringify({revision:1,jobs:[],prose,drafts,facts,transactions:[],conversations:{}});
 files['.novel-workshop/creation.json']=JSON.stringify({title:project.title,idea:project.idea});files[`${base}prose-validation.json`]=JSON.stringify({...project.validationPolicy,rounds:project.validationPolicy?.rounds??0,authorFirst:project.validationPolicy?.authorFirst??false,revision:0});
 files['.novel-workshop/preset-bindings.json']=JSON.stringify({version:1,...project.presetBindings,desktopSlots:1});files['.novel-workshop/worldbook-bindings.json']=JSON.stringify({version:1,scopes:{project:(project.worldbooks??[]).filter(b=>b.bound).map(b=>b.bookId)}});
 for(const [collection,folder,key]of [[project.presets??[],'presets','id']])for(const current of collection)for(const item of [...current.history??[],current]){
  const dir=`.novel-workshop/${folder}/${item[key]}`,token=String(item.revision??1).padStart(3,'0'),{rawText,history,...record}=item;
  files[`${dir}/r${token}.raw.txt`]=rawText??item.rawOriginal??'{}';record.rawFile=`r${token}.raw.txt`;record.normalizedFile=`r${token}.json`;files[`${dir}/r${token}.json`]=JSON.stringify(record);
 }
 return {files};
}
