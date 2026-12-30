/** Keep window shutdown independent of renderer and engine responsiveness. */
export async function engineDeadline(promise,timeoutMs){
 let timer
 try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(Error('创作引擎未及时响应'),{code:'ENGINE_UNRESPONSIVE'})),timeoutMs)})])}
 finally{clearTimeout(timer)}
}

export function createShutdownController({activity,close,choose,hide,exit,activityTimeout=2000,closeTimeout=8000}){
 let pending=null,unresponsiveDialog=false
 async function perform(){
  let active
  try{active=await engineDeadline(Promise.resolve().then(activity),activityTimeout)}
  catch{
   const answer=await choose({type:'warning',title:'创作引擎暂未响应',message:'暂时无法确认任务状态，仍要退出吗？',detail:'强制退出会中止当前请求；已写入磁盘的内容保留，尚未保存的进度可能丢失。',buttons:['返回等待','强制退出'],cancelId:0,defaultId:0})
   if(answer.response===1)exit(true)
   return
  }
  if(active){
   const answer=await choose({type:'question',title:'龙娘还有操作正在进行',message:'关闭窗口后继续在后台完成？',detail:'选择“退出应用”会停止创作请求，并等待保存与备份写入完成；已保存内容会保留。',buttons:['继续后台运行','退出应用','返回'],cancelId:2,defaultId:0})
   if(answer.response===0){hide();return}
   if(answer.response!==1)return
  }
  // Never issue duplicate close requests, and never kill a writing worker
  // automatically. Once shutdown begins, keep waiting or explicitly force exit.
  const closing=Promise.resolve().then(close).catch(()=>new Promise(()=>{}))
  while(true){
   try{await engineDeadline(closing,closeTimeout);exit(false);return}
   catch{
    const answer=await choose({type:'warning',title:'正在等待创作引擎退出',message:'引擎尚未完成退出。',detail:'可以继续等待保存完成，或强制退出。强制退出会中止请求，尚未保存的进度可能丢失。',buttons:['继续等待','强制退出'],cancelId:0,defaultId:0})
    if(answer.response===1){exit(true);return}
   }
  }
 }
 const requestClose=()=>{if(!pending)pending=perform().finally(()=>{pending=null});return pending}
 return {requestClose,async rendererUnresponsive(){
  if(pending||unresponsiveDialog)return
  unresponsiveDialog=true
  try{const answer=await choose({type:'warning',title:'龙娘代写暂未响应',message:'页面暂时没有响应。',detail:'可以等待页面恢复，或通过主进程退出应用。',buttons:['等待恢复','退出应用'],cancelId:0,defaultId:0});if(answer.response===1)await requestClose()}
  finally{unresponsiveDialog=false}
 }}
}
