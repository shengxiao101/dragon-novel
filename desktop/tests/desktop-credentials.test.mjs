import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,readFileSync,rmSync,statSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createCredentialStore} from '../apps/desktop/credentials.mjs'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(),'dragon-keyring-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const storage = {
    isEncryptionAvailable:()=>true,
    getSelectedStorageBackend:()=>'gnome_libsecret',
    encryptString:value=>Buffer.from('mock:'+value),
    decryptString:bytes=>bytes.toString().slice(5)
  }
  return {home,storage,file:join(home,'secrets.enc.json')}
}

test('Linux refuses insecure backends and still opens profiles without a key',t=>{
  const {home,storage,file} = fixture(t)
  for (const backend of ['basic_text','unknown',undefined]) {
    storage.getSelectedStorageBackend = ()=>backend
    const call = createCredentialStore(home,storage,'linux')
    assert.deepEqual(call('describe',['abc']),{configured:false,writable:false,source:'linux-keyring'})
    assert.deepEqual(call('resolve',['abc']),{value:''})
    assert.throws(()=>call('set',['abc','private']),/密钥环/)
    assert.equal(existsSync(file),false)
  }
})

test('Linux preserves encrypted entries when the keyring locks and permits explicit removal',t=>{
  const {home,storage,file} = fixture(t)
  const call = createCredentialStore(home,storage,'linux')
  call('set',['A','first'])
  call('set',['B','second'])
  const before = readFileSync(file,'utf8')
  assert.ok(!before.includes('first'))
  if (process.platform==='linux') assert.equal(statSync(file).mode & 0o777,0o600)
  storage.isEncryptionAvailable = ()=>false
  assert.equal(call('describe',['A']).configured,true)
  assert.throws(()=>call('resolve',['A']),/密钥环/)
  assert.throws(()=>call('set',['A','changed']),/密钥环/)
  assert.equal(readFileSync(file,'utf8'),before)
  call('unset',['A'])
  storage.isEncryptionAvailable = ()=>true
  storage.getSelectedStorageBackend = ()=>'kwallet6'
  assert.equal(call('resolve',['A']).value,'')
  assert.equal(createCredentialStore(home,storage,'linux')('resolve',['B']).value,'second')
})

test('Windows reads existing base64 credentials without probing Linux APIs',t=>{
  const {home,storage} = fixture(t)
  storage.getSelectedStorageBackend = ()=>assert.fail('Linux-only API')
  const call = createCredentialStore(home,storage,'win32')
  call('set',['A','existing'])
  assert.equal(call('describe',['A']).source,'windows-protected-storage')
  assert.equal(createCredentialStore(home,storage,'win32')('resolve',['A']).value,'existing')
})

test('damaged credential documents cannot be overwritten by saving a provider',t=>{
  const {home,storage,file} = fixture(t)
  const call = createCredentialStore(home,storage,'win32')
  for (const raw of ['{"secret":','null','[]','{"A":1}']) {
    writeFileSync(file,raw)
    assert.throws(()=>call('set',['B','value']),/secrets.enc.json/)
    assert.equal(readFileSync(file,'utf8'),raw)
  }
})
