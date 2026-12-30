import {build} from 'esbuild';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
const root=resolve(import.meta.dirname,'..'),shared=join(root,'vendor/shared'),manifest=JSON.parse(readFileSync(join(root,'vendor/shared-manifest.json')));
for(const [path,expected] of Object.entries(manifest.files))if(createHash('sha256').update(readFileSync(join(shared,path))).digest('hex')!==expected)throw Error(`共享源码与锁定清单不一致：${path}`);
const sourceHash=createHash('sha256').update(JSON.stringify(manifest.files)).digest('hex');
const mobileAdapterHash=createHash('sha256').update(['packages/mobile-adapters/utf8.mjs','packages/mobile-adapters/hash.mjs','packages/mobile-adapters/domain.mjs','packages/mobile-adapters/archive-format.mjs','packages/mobile-adapters/compiler-entry.mjs','tools/build-engine.mjs'].map(path=>readFileSync(join(root,path),'utf8')).join('\n')).digest('hex');
// Keep desktop import rules and leave file access, PNG decoding and large raw digests to Android.
function between(source,start,end){
 const first=source.indexOf(start),last=source.indexOf(end,first+start.length);
 if(first<0||last<0)throw Error('Desktop import module changed at '+start);
 return source.slice(0,first)+source.slice(last);
}
function before(source,marker){
 const index=source.indexOf(marker);
 if(index<0)throw Error('Desktop import module changed at '+marker);
 return source.slice(0,index);
}
function desktopImportRules(path){
 let source=readFileSync(path,'utf8').replace(/^import .* from '(?:node:[^']+|\.\.\/lib\/(?:fsx|paths|errors)\.js)'\r?\n/gm,'');
 if(path.endsWith('worldbook-import.js')){
  const rules=before(source,'export function exportRaw(');
  const digest="rawHash: sha256Text(rawOriginal),\n    rawBytes: Buffer.byteLength(rawOriginal, 'utf8'),";
  if(!rules.includes(digest))throw Error('Desktop worldbook digest fields changed');
  return rules.replace(digest,"rawHash: options.rawDigest?.hash ?? sha256Text(rawOriginal),\n    rawBytes: options.rawDigest?.bytes ?? Buffer.byteLength(rawOriginal, 'utf8'),");
 }
 if(path.endsWith('preset-revision.js')){
  source=between(source,'function readJsonStrict(','function normalizeName(');
  return before(source,'export function listRevisions(');
 }
 source=between(source,'function loadFromJsonBytes(','export function cardSpecVersion(');
 return before(source,'function decodeUtf8(')+'\nexport {decodeCardText};\n';
}
// Only the mobile gate receives cached results from the same refusal classifier.
function mobileWorkflowRules(path){
 let source=readFileSync(path,'utf8').replaceAll('\r\n','\n');
 const replace=(before,after)=>{
  if(!source.includes(before))throw Error('Desktop workflow rules changed at '+before);
  source=source.replace(before,after);
 };
 replace("const running = job => job.state === 'running'",`const running = job => job.state === 'running'
const mobileRefusals = new WeakMap()
export function attachMobileRefusals(prose) {
  for (const entry of prose ?? []) {
    if (typeof entry.refused === 'boolean') mobileRefusals.set(entry, entry.refused)
  }
}
const proseRefused = entry => mobileRefusals.get(entry) ?? !!responseRefusalCode(entry.text)`);
 replace('export function validateUnitMemory(card, prose) {','export function validateUnitMemory(card, prose, byNumber) {');
 replace('const matches = prose.filter(p => p.volume === card.volume && p.number === first+i)','const matches = byNumber ? byNumber.get(first+i) ?? [] : prose.filter(p => p.volume === card.volume && p.number === first+i)');
 replace('!responseRefusalCode(p.text) && sourceChapterIds.includes(p.id)','!proseRefused(p) && sourceChapterIds.includes(p.id)');
 replace('  const idCounts=new Map()',`  const chaptersByVolume = new Map()
  for (const chapter of prose) {
    let byNumber = chaptersByVolume.get(chapter.volume)
    if (!byNumber) chaptersByVolume.set(chapter.volume, byNumber = new Map())
    let matches = byNumber.get(chapter.number)
    if (!matches) byNumber.set(chapter.number, matches = [])
    matches.push(chapter)
  }
  const idCounts=new Map()`);
 replace('    const missingChapters = []','    const byNumber = chaptersByVolume.get(v.id) ?? new Map()\n    const missingChapters = []');
 replace('prose.filter(p => p.volume === v.id && p.number === number && p.adopted && !p.needsReview && !p.sourceMissing && !responseRefusalCode(p.text))',
  '(byNumber.get(number) ?? []).filter(p => p.adopted && !p.needsReview && !p.sourceMissing && !proseRefused(p))');
 replace('validateUnitMemory(c,prose))','validateUnitMemory(c,prose,byNumber))');
 return source;
}
// The phone reads full text only for the two previous units and current prefix.
// Older chapters still provide identity, refusal and version checks for memories.
function mobileSourceRules(path){
 const source=readFileSync(path,'utf8').replaceAll('\r\n','\n');
 const from=source.indexOf('  const rejectedProse='),to=source.indexOf('  const kind=',from);
 if(from<0||to<0)throw Error('Desktop source selection changed');
 return "import {attachMobileRefusals} from './volume-workflow-state.js'\n"+source.slice(0,from)+`
  const indexed=runtime.mobileIndex===true
  const rows=runtime.prose??[]
  if(indexed)attachMobileRefusals(rows)
  const refused=p=>indexed?p.refused:responseRefusalCode(p.text)
  const rejectedProse=rows.filter(p=>p.adopted&&refused(p))
  const prose=rows.filter(p=>p.adopted&&(indexed?p.hasText:p.text?.trim())&&!p.needsReview&&!p.sourceMissing&&!refused(p))
  const volumesIndex=new Map()
  for(const row of prose){
    if(!volumesIndex.has(row.volume))volumesIndex.set(row.volume,new Map())
    const byNumber=volumesIndex.get(row.volume)
    if(!byNumber.has(row.number))byNumber.set(row.number,[])
    byNumber.get(row.number).push(row)
  }
`+source.slice(to).replace(/validateUnitMemory\(card,(effectiveProse|prose)\)/g,'validateUnitMemory(card,$1,volumesIndex.get(card.volume))')
}
const refusalRulesHash=createHash('sha256').update(readFileSync(join(shared,'packages/novel-contracts/model-response.mjs'))).digest('hex').slice(0,16);
const compilerHash=`android-v1:${sourceHash}:${mobileAdapterHash}`;
const out=join(root,'generated');mkdirSync(out,{recursive:true});
const result=await build({absWorkingDir:root,entryPoints:['packages/mobile-adapters/compiler-entry.mjs'],bundle:true,write:false,platform:'browser',format:'iife',globalName:'DragonCompiler',target:'es2022',inject:['packages/mobile-adapters/utf8.mjs'],metafile:true,plugins:[{name:'explicit-mobile-boundary',setup(plugin){
 plugin.onLoad({filter:/legacy[\\/]src[\\/](?:compat[\\/](?:preset-revision|worldbook-import)|story-bible[\\/]character-cards-decode)\.js$/},args=>({contents:desktopImportRules(args.path),loader:'js'}));
 plugin.onLoad({filter:/prompt-compiler[\\/]src[\\/]host[\\/]unified-context-sources\.js$/},args=>({contents:mobileSourceRules(args.path),loader:'js'}));
 plugin.onResolve({filter:/^\.\/(?:field-catalog|preset-formats|worldbook-decorators)\.js$/},args=>args.importer.replaceAll('\\','/').includes('legacy/src/compat/')?{path:join(shared,'packages/prompt-compiler/src/compat',args.path)}:undefined);
 plugin.onResolve({filter:/^node:/},args=>args.path==='node:crypto'?{path:join(root,'packages/mobile-adapters/hash.mjs')}:{errors:[{text:`移动编译器禁止依赖 ${args.path}`}]} );
 plugin.onResolve({filter:/(?:json|hashing|unified-prompt-builder)\.js$/},args=>{
  const match=resolve(args.resolveDir,args.path).replaceAll('\\','/').match(/legacy\/src\/((?:lib\/(?:json|hashing)|host\/unified-prompt-builder)\.js)$/);
  return match?{path:join(shared,`packages/prompt-compiler/src/${match[1]}`)}:undefined;
 });
 plugin.onLoad({filter:/prompt-compiler[\\/]src[\\/]host[\\/]volume-workflow-state\.js$/},args=>({contents:mobileWorkflowRules(args.path),loader:'js'}));
 plugin.onResolve({filter:/^\.\/dist\/index\.mjs$/},args=>args.importer.replaceAll('\\','/').endsWith('prompt-compiler/index.mjs')?{path:join(shared,'packages/prompt-compiler/entry.mjs')}:undefined);
 plugin.onLoad({filter:/prompt-compiler[\\/]dist[\\/]manifest\.json$/},()=>({contents:JSON.stringify({compilerHash}),loader:'json'}));
}}]});
const code=result.outputFiles[0].text;
writeFileSync(join(out,'compiler.js'),code);writeFileSync(join(out,'compiler-dependencies.json'),JSON.stringify(result.metafile,null,2));
writeFileSync(join(out,'manifest.json'),JSON.stringify({bridgeVersion:1,compilerRevision:`dragon-compat-v2:${compilerHash}`,sourceHash,mobileAdapterHash,refusalRulesHash,bundleHash:createHash('sha256').update(code).digest('hex')},null,2));
const assets=join(root,'android/app/src/main/assets/engine');mkdirSync(assets,{recursive:true});writeFileSync(join(assets,'compiler.js'),code);writeFileSync(join(assets,'manifest.json'),readFileSync(join(out,'manifest.json')));
console.log(`移动编译器 ${result.outputFiles[0].contents.length} bytes；${Object.keys(result.metafile.inputs).length} 模块；无 Node 运行依赖。`);
