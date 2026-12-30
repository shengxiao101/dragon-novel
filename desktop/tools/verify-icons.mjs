import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {NtExecutable,NtExecutableResource,Resource,Data} from 'resedit'
import assert from 'node:assert/strict'

const fingerprint=icon=>`${icon.width||256}x${icon.height||256}:${createHash('sha256').update(Buffer.from(icon.bin??icon.generate())).digest('hex')}`
const expected=Data.IconFile.from(readFileSync('packaging/dragon.ico')).icons.map(i=>fingerprint(i.data)).sort()
const {version,build}=JSON.parse(readFileSync('package.json','utf8'))
const artifact=pattern=>'artifacts/'+pattern.replace('${version}',version).replace('${arch}','x64').replace('${ext}','exe')
const files=['artifacts/win-unpacked/'+build.productName+'.exe']
if(!process.argv.includes('--unpacked'))files.push(artifact(build.nsis.artifactName),artifact(build.portable.artifactName))
for(const file of files){
 const resources=NtExecutableResource.from(NtExecutable.from(readFileSync(file)))
 const groups=Resource.IconGroupEntry.fromEntries(resources.entries)
 assert.ok(groups.length,`${file} 未嵌入图标组`)
 assert.deepEqual(groups[0].getIconItemsFromEntries(resources.entries).map(fingerprint).sort(),expected,`${file} 默认图标资源与当前 ICO 不一致`)
 console.log(`图标资源通过：${file}（${expected.length} 种尺寸逐一校验）`)
}
