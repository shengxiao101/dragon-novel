import {resolve,join} from 'node:path'
import {readFileSync,readdirSync} from 'node:fs'
import {checkPureGraph,inspectPureCode} from './boundary-rules.mjs'
const root=resolve(import.meta.dirname,'../packages/prompt-compiler')
const sharedRoots=[resolve(root,'../novel-contracts')]
const source=checkPureGraph([resolve(root,'entry.mjs')],root,{sharedRoots})
const publicGraph=checkPureGraph([resolve(root,'index.mjs'),resolve(root,'book-ideation.mjs')],root,{sharedRoots})
checkPureGraph([resolve(root,'../error-core/index.mjs')],resolve(root,'../error-core'),{crypto:false})
console.log(`AST边界通过：独立源码${source.size}个文件、公共入口${publicGraph.size}个文件；无宿主、网络或隐式时间/随机数。`)
function checkCallers(dir){
  if(resolve(dir)===root)return
  for(const entry of readdirSync(dir,{withFileTypes:true})){const file=join(dir,entry.name);if(entry.isDirectory()){if(!['assets','schemas','node_modules','dist'].includes(entry.name))checkCallers(file)}else if(/\.(?:mjs|cjs|js|tsx|ts)$/.test(file)){for(const dependency of inspectPureCode(readFileSync(file,'utf8'),file).imports)if(/prompt-compiler\/(?:src\/|dist\/|entry\.mjs)/.test(dependency))throw Error(`生产调用绕过公共验证入口：${file}`)}}
}
checkCallers(resolve(root,'../../apps'));checkCallers(resolve(root,'..'))
