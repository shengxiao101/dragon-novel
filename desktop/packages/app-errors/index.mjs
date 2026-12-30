/** Shared, serializable errors. No UI, storage, transport or prompt dependencies. */
let serial=0
import {isCancellation,shortReasons as descriptions} from '../error-core/index.mjs'
import {safeDiagnostics} from './diagnostics.mjs'
import {safeText} from './text.mjs'
export {safeText} from './text.mjs'
const operations={'comfy.read':'读取ComfyUI设置','comfy.save':'保存ComfyUI设置','comfy.test':'测试ComfyUI连接','portrait.read':'读取角色立绘','library.list':'读取书架','library.create':'创建作品','library.ideate':'建书构思','library.cancel-ideation':'停止建书构思','workspace.read':'读取作品','chapter.read':'读取正文','chapter.save':'保存正文','settings.read':'读取设置','settings.save':'保存设置','settings.test':'测试模型连接','settings.models':'获取模型','settings.probe':'测试模型','settings.cancel':'取消连接请求','export.prose':'导出正文','importProject':'导入作品','backupProject':'备份作品','openFile':'读取文件','saveFile':'导出文件'}
export const isNormalOutcome=isCancellation
export function operationName(context={}){
 if(context.operation)return context.operation
 if(context.kind==='prose-validation')return `第${context.number??''}章校验`
 if(context.kind==='prose-outline')return `第${context.number??''}章章纲生成`
 if(context.kind==='prose')return `第${context.number??context.start??''}章正文生成`
 if(context.kind==='unit-memory')return '单元记忆更新'
 if(context.action==='portrait-start'||context.action==='portrait-stop')return '角色立绘'
 if(context.action==='character-portrait-prompt')return '立绘提示词生成'
 if(context.kind?.startsWith('character'))return '角色生成'
 if(context.kind==='preparation')return context.phase==='P0'?'龙娘构思':`${context.phase??'设定'}生成`
 return operations[context.method]??(context.method?.startsWith('presets.')?'预设操作':context.method?.startsWith('worldbooks.')?'世界书操作':'操作')
}
export function normalizeError(error,context={}){
 const source=error?.diagnostic??error??{},message=safeText(source.reason??source.message??(typeof error==='string'?error:'未知错误'))
 const cancelled=isCancellation(error)
 let code=cancelled?'CANCELLED':source.code??error?.code??'APP_ERROR'
 const httpStatus=source.httpStatus??error?.httpStatus??(Number(/(?:HTTP|status[=:]?)\s*(\d{3})/i.exec(message)?.[1])||undefined)
 if(code==='APP_ERROR'&&/网络|连接失败|fetch failed|ECONN|ENOTFOUND/.test(message))code='TRANSPORT'
 if(httpStatus&&code==='APP_ERROR')code=httpStatus===401?'AUTH':httpStatus===403?'PERMISSION':httpStatus===404?'NOT_FOUND':httpStatus===429?'RATE_LIMIT':httpStatus>=500?'SERVER':'BAD_REQUEST'
 const reconnects=source.reconnects??error?.reconnects??0
 const reason=descriptions[code]??message.replace(/\s+/g,' ').slice(0,24)
 const operation=operationName(context)
 return {schemaVersion:1,outcome:cancelled?'cancelled':'failed',...safeDiagnostics({...error,...source,...context}),id:source.errorId??source.id??error?.errorId??context.id??`error-${Date.now()}-${++serial}`,code:String(code),title:safeText(context.title??(context.operation||context.method||context.kind?`${operation}失败`:source.title??`${operation}失败`)).slice(0,16),summary:safeText(source.summary??`${reason}${reconnects?`，重连${reconnects}次仍未成功`:''}`).slice(0,26),message,httpStatus,reconnects,model:safeText(context.model??source.model),phase:context.phase??source.phase,number:context.number??source.number,projectId:context.projectId??source.projectId,requestId:source.requestId??context.requestId,transportCause:safeText(source.transportCause??error?.cause?.code),createdAt:Number.isFinite(source.createdAt)?source.createdAt:Number.isFinite(error?.createdAt)?error.createdAt:Date.now()}
}
export function errorFromRecord(record){return Object.assign(new Error(record.message??record.summary),record,{errorId:record.id})}
