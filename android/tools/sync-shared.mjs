import {mkdtempSync,renameSync,rmSync,cpSync,existsSync,mkdirSync,readFileSync,writeFileSync,readdirSync} from 'node:fs';
import {resolve,relative,join} from 'node:path';
import {createHash} from 'node:crypto';
const root=resolve(import.meta.dirname,'..');
const sourceArg=process.argv.indexOf('--source');
if(sourceArg<0)throw Error('显式指定 --source <dragon-novel 源码目录>；构建不会读取相邻项目');
const source=resolve(process.argv[sourceArg+1]),vendor=join(root,'vendor')
const current=join(vendor,'shared'),manifest=join(vendor,'shared-manifest.json')
mkdirSync(vendor,{recursive:true})
const scratch=mkdtempSync(join(vendor,'.sync-')),target=join(scratch,'next')
const backup=join(scratch,'previous')
try {
const paths=['packages/prompt-compiler','packages/novel-contracts','packages/card-presentation','packages/error-core','packages/app-errors','tests/golden/compiler-baseline.json','apps/renderer/worldbook-editing.mjs','LICENSE'];
for(const path of paths){if(!existsSync(join(source,path)))throw Error(`来源不完整：${path}`);mkdirSync(resolve(target,path,'..'),{recursive:true});cpSync(join(source,path),join(target,path),{recursive:true});}
const visited=new Set();
function copyGraph(file){
 file=resolve(file);if(visited.has(file))return;visited.add(file);
 const rel=relative(source,file);if(rel.startsWith('..'))throw Error('共享依赖越出来源目录');
 const text=readFileSync(file,'utf8');mkdirSync(resolve(target,rel,'..'),{recursive:true});cpSync(file,join(target,rel));
 if(/legacy\/src\/(?:lib\/(json|hashing)|host\/unified-prompt-builder)\.js$/.test(rel.replaceAll('\\','/')))return; // Explicit pure-module build aliases.
 for(const match of text.matchAll(/(?:from\s*|import\s*)['"]([^'"]+)['"]/g)){
  if(match[1].startsWith('.'))copyGraph(resolve(file,'..',match[1]));
  else if(match[1]!=='node:crypto')throw Error(`需显式适配宿主依赖：${rel} -> ${match[1]}`);
 }
}
for(const file of ['portrait-prompt.js','workflow-v2-candidates.js','preparation-report.js','prose-validation-local.js'])copyGraph(join(source,'packages/novel-domain/legacy/src/host',file));
copyGraph(join(source,'packages/novel-domain/legacy/src/runtime/frontmatter.js'));
// File I/O stays native. The Android bundle projects only the import rules from these locked modules.
for(const path of ['compat/preset-revision.js','compat/worldbook-import.js','story-bible/character-cards-decode.js']){
 const file=join('packages/novel-domain/legacy/src',path);
 mkdirSync(resolve(target,file,'..'),{recursive:true});
 cpSync(join(source,file),join(target,file));
}
const files={};
function walk(dir){for(const item of readdirSync(dir,{withFileTypes:true})){const file=join(dir,item.name);if(item.isDirectory())walk(file);else files[relative(target,file).replaceAll('\\','/')]=createHash('sha256').update(readFileSync(file)).digest('hex');}}
walk(target);
// The manifest lives outside the snapshot so it cannot hash itself.
writeFileSync(join(scratch,'manifest.json'),JSON.stringify({version:1,sourceProduct:'dragon-novel',sourceVersion:JSON.parse(readFileSync(join(source,'package.json'))).version,scope:paths,files},null,2));
// Publish only after all source files and their dependencies were copied.
if(existsSync(current)){
 const previous=JSON.parse(readFileSync(manifest,'utf8')).files
 for(const name of readdirSync(current,{recursive:true,withFileTypes:true})){
  if(name.isDirectory())continue
  const file=join(name.parentPath,name.name),key=relative(current,file).replaceAll('\\','/')
  if(!name.isFile()||!Object.hasOwn(previous,key)||createHash('sha256').update(readFileSync(file)).digest('hex')!==previous[key])
    throw Error('快照含未登记或本地修改的文件，未替换：'+key)
 }
 renameSync(current,backup)
}
try{
 renameSync(target,current)
 try{renameSync(join(scratch,'manifest.json'),manifest)}
 catch(error){renameSync(current,target);throw error}
}catch(error){
 if(existsSync(backup))renameSync(backup,current)
 throw error
}
if(existsSync(backup))rmSync(backup,{recursive:true})
console.log(`已固定 ${Object.keys(files).length} 个共享文件；未复制作品、凭据或发行包。`);
}finally{
 // Keep a recoverable copy if restoring the previous snapshot failed.
 if(!existsSync(backup))rmSync(scratch,{recursive:true,force:true})
}
