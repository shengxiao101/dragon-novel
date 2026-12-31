import assert from 'node:assert/strict'
import {test} from 'node:test'
import {DEFAULT_REPOSITORY,repository,newer,latest} from './updates.mjs'
const asset=(name)=>({name,size:42,state:'uploaded',digest:'sha256:'+'e'.repeat(64)})
const release={tag_name:'v8.0.0',assets:[
  asset('DragonNovel-Setup-0.1.2-x64.exe'),asset('DragonNovel-Portable-0.1.2-x64.exe'),
  asset('DragonNovel-Android-0.2.0-beta.40.apk'),asset('DragonNovel-Linux-0.1.2-x64.AppImage'),
  asset('DragonNovel-Linux-0.1.2-x64.tar.gz')]}
const fetchRelease=async(url,options)=>{
  assert.equal(url,'https://api.github.com/repos/owner/project/releases/latest')
  assert.equal(options.credentials,'omit')
  return Response.json(release)
}
test('only GitHub repositories can be configured',()=>{
  assert.equal(DEFAULT_REPOSITORY,'shengxiao101/dragon-novel')
  assert.equal(repository(DEFAULT_REPOSITORY),DEFAULT_REPOSITORY)
  for(const name of ['owner/project','https://github.com/owner/project.git','https://github.com/owner/project/'])assert.equal(repository(name),'owner/project')
  for(const bad of ['','https://github.com.evil.co/a/b','owner/..','owner/p?key=abc','user@host/path','https://example.net/a/b','owner/project/releases','../app','a/b#c','a/b%2fx'])assert.equal(repository(bad),'')
})
test('platform versions compare numerically including prereleases',()=>{
  for(const [a,b] of [['0.10.0','0.9.1'],['1.0.0','1.0.0-beta.20'],['1.0.0-beta.10','1.0.0-beta.9'],['1.0.0-rc.1','1.0.0-beta.99']]){
    assert.equal(newer(a,b),true)
    assert.equal(newer(b,a),false)
    assert.equal(newer(a,a),false)
  }
  for(const bad of ['v2','0.1.a','0.1.0-1..3','1.0.0/../x'])assert.throws(()=>newer(bad,'0.1.0'))
})
test('release tag does not override the platform version, channel or architecture',async()=>{
  for(const [index,kind] of ['setup','portable','android','appimage','archive'].entries()){
    const item=await latest('owner/project',kind,'0.1.1',fetchRelease)
    assert.equal(item.name,release.assets[index].name)
    assert.equal(item.version,kind==='android'?'0.2.0-beta.40':'0.1.2')
    assert.equal(item.url,'https://github.com/owner/project/releases/download/v8.0.0/'+item.name)
    assert.equal(await latest('owner/project',kind,item.version,fetchRelease),null)
  }
})
test('missing, ambiguous and unverified assets do not enable an update',async()=>{
  const file=release.assets[0]
  const run=r=>latest('owner/project','setup','0.1.0',async()=>r)
  for(const assets of [[],[file,file],[{...file,digest:null}],[{...file,size:0}],[{...file,state:'pending'}],[asset('DragonNovel-Setup-0.2.0-arm64.exe')]]){
    await assert.rejects(run(Response.json({...release,assets})))
  }
  for(const info of [{draft:true},{prerelease:true},{tag_name:'../bad'}])await assert.rejects(run(Response.json({...release,...info})))
  await assert.rejects(run(new Response('',{status:404})),/missing/)
  await assert.rejects(run(new Response('',{status:503})),/network/)
})
