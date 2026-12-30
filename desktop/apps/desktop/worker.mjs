import {parentPort,workerData} from 'node:worker_threads'
import {createDesktopService} from '../../packages/workflow-runtime/service.mjs'
import {normalizeError} from '../../packages/app-errors/index.mjs'
const port=process.parentPort??parentPort
const send=value=>port.postMessage(value)
const secrets=new Map();let serial=0
const request=(method,...args)=>new Promise((resolve,reject)=>{const id=++serial;secrets.set(id,{resolve,reject});send({type:'credential',id,method,args})})
const credentials={resolve:name=>request('resolve',name),describe:name=>request('describe',name),set:(name,value)=>request('set',name,value),unset:name=>request('unset',name)}
let service,startupError
// Chromium follows the OS proxy (including PAC); Node HTTP/fetch does not.
// Keep Electron ownership here so the domain and prompt compiler remain portable.
const electronNet=process.type==='utility'?(await import('electron')).net:undefined
const networkFetch=electronNet?.fetch.bind(electronNet)
const ready=createDesktopService({home:workerData?.home??process.argv[2],credentials,networkFetch,onEvent:event=>send({type:'event',event})}).then(value=>{service=value;send({type:'ready'});const heartbeat=setInterval(()=>send({type:'heartbeat'}),3000);heartbeat.unref?.()}).catch(error=>{startupError=error;send({type:'fatal',error:error.message})})
port.on('message',async event=>{
  const message=process.parentPort?event.data:event
  if(message.type==='credential-result'){const p=secrets.get(message.id);if(!p)return;secrets.delete(message.id);message.error?p.reject(Error(message.error)):p.resolve(message.result);return}
  try{await ready;if(startupError)throw startupError;let result
    if(message.method==='system.close'){await service.close();result=true}
    else if(message.method==='system.active')result=service.activeCount()
    else if(message.method==='system.import')result=await service.importProject(message.input.source)
    else if(message.method==='system.backup')result=await service.exportProject(message.input.projectId,message.input.destination)
    else result=await service.call(message.method,message.input)
    send({type:'response',id:message.id,result})
  }catch(error){send({type:'response',id:message.id,error:normalizeError(error,{method:message.method})})}
})
