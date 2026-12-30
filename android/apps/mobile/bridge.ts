import {Capacitor,registerPlugin,type PluginListenerHandle} from '@capacitor/core';
export type RecordValue=Record<string,any>;
export type CreationLink={projectId:string;jobId:string};
export const openRepository=(repo:string)=>isNative?native.openRepository({repo}):window.open('https://github.com/'+repo,'_blank','noopener,noreferrer');
export const installUpdate=(input:RecordValue)=>native.installUpdate(input);
const native=registerPlugin<{openRepository(input:{repo:string}):Promise<void>;installUpdate(input:RecordValue):Promise<{message:string}>;setAppLanguage(input:{language:string}):Promise<void>;execute(input:{envelope:RecordValue}):Promise<RecordValue>;chooseFile(input:{kind:string}):Promise<RecordValue>;saveFile(input:RecordValue):Promise<RecordValue>;saveText(input:{name:string;text:string}):Promise<RecordValue>;minimizeApp():Promise<void>;openCreationNotificationSettings():Promise<void>;takeCreationLink():Promise<Partial<CreationLink>>;addListener(event:string,listener:(event:RecordValue)=>void):Promise<PluginListenerHandle>}>('DragonBridge');
export const isNative=Capacitor.isNativePlatform();
export async function request(method:string,input:RecordValue={},requestId=crypto.randomUUID()):Promise<RecordValue>{
 if(!isNative){if(method==='library.list')return {works:[]};if(method==='capabilities')return {platform:'web-preview'};throw Error('此功能需要 Android 应用，请安装构建的 APK。');}
 const result=await native.execute({envelope:{bridgeVersion:1,method,input,requestId}});
 if(result.error)throw Object.assign(Error(result.error.message),{code:result.error.code});return result;
}
export async function subscribe(listener:(event:RecordValue)=>void){if(!isNative)return ()=>{};const handle=await native.addListener('engineEvent',listener);return ()=>{void handle.remove();};}
export async function exportProse(projectId:string,volume:string,range?:{start:number;end:number;includeDrafts:boolean}){
 const file=await request('export.prose',{projectId,volume,includeDrafts:true,...range,stageFile:true});
 return file.token?native.saveFile(file):native.saveText({name:file.name,text:file.text});
}
export async function syncAppLanguage(language:string){if(isNative)await native.setAppLanguage({language}).catch(()=>{})}
export async function leaveApp(){if(isNative)await native.minimizeApp();}
export async function openCreationNotificationSettings(){if(isNative)await native.openCreationNotificationSettings();}
export async function takeCreationLink():Promise<CreationLink|null>{
 if(!isNative)return null;
 const {projectId,jobId}=await native.takeCreationLink();
 return projectId&&jobId?{projectId,jobId}:null;
}
export async function chooseFile(kind:string){if(!isNative)throw Error('文件导入请使用 Android 应用');const file=await native.chooseFile({kind});return file.cancelled?null:file;}
export async function saveFile(file:RecordValue){return native.saveFile(file);}
export function imageUrl(path:string){return Capacitor.convertFileSrc(path);}

export async function exportText(file:RecordValue){return native.saveText({name:file.name,text:file.text});}
