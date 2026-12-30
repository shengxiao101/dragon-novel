import {_electron as electron} from 'playwright'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {createServer as httpsServer} from 'node:https'
import {connect} from 'node:net'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

// Only this isolated Electron session trusts the temporary fake relay certificate.
const home=mkdtempSync(join(tmpdir(),'dragon-proxy-')),seen=[],tunnels=[],sockets=new Set()
let mode='ok',stalled,streamClosed
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
const handler=async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk
  seen.push({url:req.url,key:req.headers.authorization,body:raw})
  if(mode==='auth'){res.writeHead(401);res.end('{}');return}
  if(mode==='transient'){mode='ok';res.writeHead(503);res.end('{}');return}
  if(mode==='stall'){res.setHeader('Content-Type','text/event-stream');res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');res.on('close',()=>streamClosed?.());stalled?.();return}
  if(req.url.endsWith('/models')){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({data:[{id:'proxy-model'}]}));return}
  const data=JSON.parse(raw),text=data.messages[0]?.content?.includes('帮助作者生成或润色建书信息')?JSON.stringify({title:'代理构思',idea:'经过系统代理的模型生成。'}):'OK'
  res.setHeader('Content-Type','text/event-stream')
  res.write(`data: ${JSON.stringify({choices:[{delta:{content:text},finish_reason:'stop'}]})}\n\n`)
  res.end('data: [DONE]\n\n')
}
let application,tls,proxy
try{
  execFileSync(process.env.OPENSSL_PATH??'D:/work/msys64/ucrt64/bin/openssl.exe',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(home,'key.pem'),'-out',join(home,'cert.pem'),'-days','1','-subj','/CN=relay.example.invalid','-addext','subjectAltName=DNS:relay.example.invalid'],{stdio:'ignore',windowsHide:true})
  const openssl=process.env.OPENSSL_PATH??'D:/work/msys64/ucrt64/bin/openssl.exe'
  const publicKey=execFileSync(openssl,['x509','-in',join(home,'cert.pem'),'-pubkey','-noout'],{windowsHide:true})
  const spki=createHash('sha256').update(execFileSync(openssl,['pkey','-pubin','-outform','DER'],{input:publicKey,windowsHide:true})).digest('base64')
  tls=httpsServer({key:readFileSync(join(home,'key.pem')),cert:readFileSync(join(home,'cert.pem'))},handler);await listen(tls)
  proxy=createServer((req,res)=>{assert.match(req.url,/^http:\/\/relay\.example\.invalid\//);handler(req,res)})
  proxy.on('connect',(req,client,head)=>{
    tunnels.push(req.url)
    if(req.url!=='relay.example.invalid:443'){client.destroy();return}
    const upstream=connect(tls.address().port,'127.0.0.1',()=>{client.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)upstream.write(head);upstream.pipe(client);client.pipe(upstream)})
    for(const socket of [client,upstream]){sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.on('error',()=>{client.destroy();upstream.destroy()})}
  });await listen(proxy)
  const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
  const packaged=process.argv.includes('--packaged'),args=[`--user-data-dir=${join(home,'electron-profile')}`,`--proxy-server=http://127.0.0.1:${proxy.address().port}`,`--ignore-certificate-errors-spki-list=${spki}`]
  application=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
  const page=await application.firstWindow();await page.waitForFunction(()=>!!window.dragon)
  await page.evaluate(()=>window.dragon.call('settings.read'))
  const results=await page.evaluate(async()=>{
    const call=async(method,input)=>{try{return await window.dragon.call(method,input)}catch(error){throw Error(JSON.stringify({method,error}))}},provider=baseUrl=>({id:'proxy-test',name:'隔离代理验收',baseUrl,apiKey:'fake-proxy-key'}),model={id:'proxy-model',name:'代理模型',model:'proxy-model',contextLimit:131072,outputReserve:8192,timeout:30,maxRetries:0}
    const http=await call('settings.models',{requestId:crypto.randomUUID(),provider:provider('http://relay.example.invalid/v1')})
    const https=await call('settings.models',{requestId:crypto.randomUUID(),provider:provider('https://relay.example.invalid/v1')})
    const probe=await call('settings.probe',{requestId:crypto.randomUUID(),provider:provider('https://relay.example.invalid/v1'),model})
    const settings=await call('settings.read')
    await call('settings.save',{revision:settings.revision,profile:{...model,...provider('https://relay.example.invalid/v1')},defaults:{global:'proxy-test'}})
    const generated=await call('library.ideate',{requestId:crypto.randomUUID(),title:'',idea:'',genre:'奇幻',volumeCount:1,chapterCount:15})
    return {http,https,probe,generated}
  })
  assert.deepEqual(results.http.models,['proxy-model']);assert.deepEqual(results.https.models,['proxy-model']);assert.equal(results.probe.ok,true);assert.equal(results.generated.title,'代理构思')
  assert.equal(seen.length,4);assert.ok(tunnels.length>=1);assert.ok(seen.every(request=>request.key==='Bearer fake-proxy-key'))
  const probe=()=>page.evaluate(async()=>{
    try{return await window.dragon.call('settings.probe',{requestId:crypto.randomUUID(),provider:{id:'draft',name:'代理测试',baseUrl:'https://relay.example.invalid/v1',apiKey:'fake-proxy-key'},model:{id:'test',name:'test',model:'test',contextLimit:131072,outputReserve:8192,timeout:30,maxRetries:0}})}catch(error){return {code:error.code}}
  })
  mode='auth';assert.equal((await probe()).code,'AUTH');assert.equal(seen.length,5)
  mode='transient';assert.equal((await probe()).ok,true);assert.equal(seen.length,7)
  mode='stall';const started=new Promise(resolve=>{stalled=resolve}),closed=new Promise(resolve=>{streamClosed=resolve})
  await page.evaluate(()=>{window.proxyRequestId=crypto.randomUUID();window.proxyPending=window.dragon.call('settings.probe',{requestId:window.proxyRequestId,provider:{id:'draft',name:'代理测试',baseUrl:'https://relay.example.invalid/v1',apiKey:'fake-proxy-key'},model:{id:'test',name:'test',model:'test',contextLimit:131072,outputReserve:8192,timeout:30,maxRetries:0}});return true})
  await started
  const cancelled=await page.evaluate(async()=>{await window.dragon.call('settings.cancel',{requestId:window.proxyRequestId});return await window.proxyPending})
  assert.equal(cancelled.cancelled,true);await Promise.race([closed,new Promise((_,reject)=>setTimeout(()=>reject(Error('取消未关闭代理流')),3000))]);assert.equal(seen.length,8)
  console.log(JSON.stringify({packaged,httpCatalog:true,httpsCatalog:true,probe:true,generation:true,authNoRetry:true,reconnect:true,cancel:true,requests:seen.length,httpsTunnels:tunnels.length}))
}finally{
  if(application)await application.close()
  for(const socket of sockets)socket.destroy()
  proxy?.closeAllConnections();proxy?.close();tls?.closeAllConnections();tls?.close()
  rmSync(home,{recursive:true,force:true})
}
