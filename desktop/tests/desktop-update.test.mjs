import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {download,stageUpdate} from '../apps/desktop/update.mjs'

test('staging verifies the actual bytes and refuses to overwrite an existing file',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dragon-test-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const payload='test package'
  const asset={url:'https://github.com/example/test',size:payload.length,hash:createHash('sha256').update(payload).digest('hex')}
  const request=async()=>new Response(payload)
  const dest=join(dir,'file')
  await download(asset,dest,request)
  assert.equal(await readFile(dest,'utf8'),payload)
  await assert.rejects(download(asset,dest,request),/EEXIST/)
  for(const size of [1,50])await assert.rejects(download({...asset,size},join(dir,String(size)),request))
  await assert.rejects(download({...asset,hash:'0'.repeat(64)},join(dir,'corrupt'),request),/Invalid update/)
})
test('a development instance cannot install or shut down',async()=>{
  assert.equal(await stageUpdate({app:{isPackaged:false}}),'请在正式安装包中使用自动更新')
})
