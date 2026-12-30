/** Explicit domain snapshot upgrade. Normal builds never read adjacent repositories. */
import {cpSync,existsSync,writeFileSync} from 'node:fs'
import {resolve,join} from 'node:path'
const at=process.argv.indexOf('--source')
if(at<0||!process.argv[at+1])throw Error('请显式提供 --source <小说工坊源码目录>；同步后应重新构建并运行兼容测试')
const source=resolve(process.argv[at+1]),root=resolve(import.meta.dirname,'..'),target=join(root,'packages/novel-domain/legacy')
if(!existsSync(join(source,'src/host/workflow-v2-store.js')))throw Error('源码目录不正确')
for(const item of ['src','assets','schemas','LICENSE'])cpSync(join(source,item),join(target,item),{recursive:true})
writeFileSync(join(target,'snapshot-origin.json'),JSON.stringify({source,upgradedAt:new Date().toISOString()},null,2))
console.log('领域快照已显式同步；独立提示词源码不受此命令覆盖。')
