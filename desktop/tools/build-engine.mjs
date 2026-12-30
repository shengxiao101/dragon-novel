import {cpSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {resolve,join} from 'node:path'
import {createHash} from 'node:crypto'
import {build} from 'esbuild'
const root=resolve(import.meta.dirname,'..'),legacy=join(root,'packages/novel-domain/legacy'),compiler=join(root,'packages/prompt-compiler')
if(!existsSync(join(legacy,'src/host/workflow-v2-store.js')))throw Error('固定的领域快照缺失，请显式运行 sync:engine')
cpSync(join(root,'packages/novel-domain/overrides'),legacy,{recursive:true})
mkdirSync(join(compiler,'dist'),{recursive:true})
const result=await build({absWorkingDir:root,entryPoints:[join(compiler,'entry.mjs')],outfile:join(compiler,'dist/index.mjs'),bundle:true,platform:'node',format:'esm',target:'node22',metafile:true,legalComments:'inline',plugins:[{name:'pure-compiler-imports',setup(plugin){plugin.onResolve({filter:/^[^./]/},args=>args.kind==='entry-point'?undefined:args.path==='node:crypto'?{path:args.path,external:true}:{errors:[{text:`纯编译器出现外部依赖：${args.path}`}]} )}}]})
writeFileSync(join(compiler,'dist/dependencies.json'),JSON.stringify(result.metafile,null,2))
const bundleHash=createHash('sha256').update(readFileSync(join(compiler,'dist/index.mjs'))).digest('hex')
const sourceHashes=Object.fromEntries(Object.keys(result.metafile.inputs).sort().map(file=>[file,createHash('sha256').update(readFileSync(resolve(root,file))).digest('hex')]))
const publicHashes=Object.fromEntries(['index.mjs','contract.mjs','book-ideation.mjs'].map(file=>[file,createHash('sha256').update(readFileSync(join(compiler,file))).digest('hex')]))
const compilerHash=createHash('sha256').update(JSON.stringify({bundleHash,publicHashes})).digest('hex')
writeFileSync(join(compiler,'dist/manifest.json'),JSON.stringify({contractVersion:'prompt-compile-v1',compilerRevision:'dragon-compat-v2',compilerHash,bundleHash,source:'dragon-owned-v1',inputCount:Object.keys(result.metafile.inputs).length,sourceHashes,publicHashes},null,2))
writeFileSync(join(legacy,'package.json'),JSON.stringify({name:'@dragon/novel-domain-snapshot',type:'module',version:'0.1.0',private:true},null,2))
console.log(`独立提示词编译器：${Object.keys(sourceHashes).length} 模块，SHA256 ${bundleHash.slice(0,16)}；领域快照只应用桌面覆盖，不自动同步外部源码。`)
await import('./check-boundaries.mjs')
