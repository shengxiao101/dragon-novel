import {readFileSync, readdirSync, statSync, existsSync} from 'node:fs'
import {resolve, relative, sep} from 'node:path'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'

const root = resolve(import.meta.dirname,'..')
const desktop = resolve(root,'desktop')
const mobileVersion = JSON.parse(readFileSync(resolve(root,'android/package.json'),'utf8')).version
const gradle = readFileSync(resolve(root,'android/android/app/build.gradle'),'utf8')
const versionNames = [...gradle.matchAll(/^\s*versionName\s+["']([^"']+)["']/gm)].map(match=>match[1])
assert.deepEqual(versionNames,[mobileVersion],'Android package.json 与 Gradle 的 versionName 必须一致')
const snapshot = resolve(root,'android/vendor/shared')
const manifest = JSON.parse(readFileSync(resolve(root,'android/vendor/shared-manifest.json'),'utf8'))
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const files = dir => readdirSync(dir,{recursive:true}).filter(p=>statSync(resolve(dir,p)).isFile()).map(p=>p.split(sep).join('/')).sort()
assert.deepEqual(files(snapshot),Object.keys(manifest.files).sort(),'安卓共享快照含未登记或缺失的文件')
const hasBuild = existsSync(resolve(desktop,'packages/prompt-compiler/dist/index.mjs'))
if (process.argv.includes('--built')) assert.ok(hasBuild,'请先在 desktop 中运行 npm run prepare:engine')
let matched=0
for (const [name,digest] of Object.entries(manifest.files)){
  assert.ok(!relative(snapshot,resolve(snapshot,name)).startsWith('..'))
  assert.equal(hash(resolve(snapshot,name)),digest,'安卓快照与锁定清单不一致 '+name)
  if (!hasBuild && name.startsWith('packages/prompt-compiler/dist/')) continue
  assert.equal(hash(resolve(desktop,name)),digest,'两端共享文件不一致 '+name)
  matched++
}
for(const name of files(resolve(desktop,'packages/novel-domain/overrides'))){
  const base=resolve(desktop,'packages/novel-domain')
  assert.equal(hash(resolve(base,'overrides',name)),hash(resolve(base,'legacy',name)),'领域快照未更新 '+name)
}
console.log('锁定文件 '+Object.keys(manifest.files).length+'，逐字节对齐 '+matched+'，领域覆盖检查通过。')
