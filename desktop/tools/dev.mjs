import {createServer} from 'vite'
import {createServer as httpServer} from 'node:http'
import {Worker} from 'node:worker_threads'
import {spawn} from 'node:child_process'
import {resolve,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import electron from 'electron'
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..')
await import('./build-engine.mjs')
const web=process.argv.includes('--web'),vite=await createServer({root});await vite.listen()
let child,api,worker
if(web){
  const credentials=new Map(),clients=new Set(),pending=new Map();let serial=0
  worker=new Worker(new URL('../apps/desktop/worker.mjs',import.meta.url),{workerData:{home:resolve(root,'.dev-data')}})
  worker.on('message',message=>{
    if(message.type==='credential'){const [key,value]=message.args;let result;if(message.method==='resolve')result={value:credentials.get(key)??''};if(message.method==='describe')result={configured:credentials.has(key),writable:true,source:'development-memory'};if(message.method==='set'){credentials.set(key,value);result={ok:true}}if(message.method==='unset'){credentials.delete(key);result={ok:true}}worker.postMessage({type:'credential-result',id:message.id,result});return}
    if(message.type==='event'){for(const client of clients)client.write(`data: ${JSON.stringify(message.event)}\n\n`);return}
    const item=pending.get(message.id);if(item){pending.delete(message.id);item(message)}
  })
  api=httpServer(async(req,res)=>{
    const origin=req.headers.origin;if(origin&&origin!=='http://127.0.0.1:5178'){res.writeHead(403);res.end();return}
    res.setHeader('Access-Control-Allow-Origin','http://127.0.0.1:5178');res.setHeader('Access-Control-Allow-Headers','Content-Type');res.setHeader('Cache-Control','no-store')
    if(req.method==='OPTIONS'){res.end();return}
    if(req.url==='/events'){res.writeHead(200,{'Content-Type':'text/event-stream'});clients.add(res);req.on('close',()=>clients.delete(res));return}
    if(req.method!=='POST'){res.writeHead(405);res.end();return}
    let raw='';for await(const part of req){raw+=part;if(Buffer.byteLength(raw)>24*1024*1024){res.writeHead(413);res.end();return}}
    try{const {method,input}=JSON.parse(raw);if(typeof method!=='string'||method.startsWith('system.'))throw Error('接口无效');const id=++serial;const reply=await new Promise(resolve=>{pending.set(id,resolve);worker.postMessage({id,method,input})});res.setHeader('Content-Type','application/json');res.end(JSON.stringify(reply))}catch(error){res.writeHead(400);res.end(JSON.stringify({error:{message:error.message}}))}
  }).listen(4179,'127.0.0.1')
  console.log('预览：http://127.0.0.1:5178；开发凭据仅存内存。')
}else{child=spawn(electron,['.'],{cwd:root,env:{...process.env,DRAGON_DEV_URL:'http://127.0.0.1:5178'},stdio:'inherit'});child.on('exit',()=>shutdown())}
function shutdown(){api?.close();worker?.terminate();child?.kill();vite.close();process.exit()}
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown)
