import {existsSync,mkdirSync,readFileSync,writeFileSync,copyFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const root=resolve(import.meta.dirname,'..'),sdk=process.env.ANDROID_HOME??join(root,'.tools/android-sdk');
if(!existsSync(join(sdk,'platforms/android-36/android.jar')))throw Error('请安装 Android SDK 36 并设置 ANDROID_HOME；也可使用项目 .tools/android-sdk');
writeFileSync(join(root,'android/local.properties'),`sdk.dir=${sdk.replaceAll('\\','/').replace(/^([A-Za-z]):/,'$1\\:')}\n`);
const jdk=process.env.JAVA_HOME??(existsSync('C:/Program Files/Java/latest/jdk-21')?'C:/Program Files/Java/latest/jdk-21':undefined);
const local=join(root,'.tools/gradle-8.14.3/bin/gradle.bat'),wrapper=process.platform==='win32'?'gradlew.bat':'./gradlew';
const tasks=process.argv.slice(2).length?process.argv.slice(2):[':app:assembleDebug'];
const args=[...(existsSync(local)?['-p',join(root,'android')]:[]),...(process.env.DRAGON_GRADLE_PROXY?(()=>{const p=new URL(process.env.DRAGON_GRADLE_PROXY);if(p.username||p.password)throw Error('不在命令行中传递代理密码');return [`-Dhttps.proxyHost=${p.hostname}`,`-Dhttps.proxyPort=${p.port}`,`-Dhttp.proxyHost=${p.hostname}`,`-Dhttp.proxyPort=${p.port}`]})():[]),...tasks,'--console=plain'];
const command=existsSync(local)?local:wrapper;
const options={cwd:join(root,'android'),stdio:'inherit',env:{...process.env,...(jdk?{JAVA_HOME:jdk}:{})}};
const quote=value=>{if(/["%\r\n&|<>^!]/.test(value))throw Error('构建参数含有不支持的 shell 字符');return `"${value}"`;};
const result=process.platform==='win32'?spawnSync(process.env.ComSpec??'cmd.exe',['/d','/s','/c',`"${[command,...args].map(quote).join(' ')}"`],{...options,windowsVerbatimArguments:true}):spawnSync(command,args,options);
if(result.status!==0)process.exit(result.status??1);
const apk=join(root,'android/app/build/outputs/apk/debug/app-debug.apk');
if(tasks.some(task=>task.endsWith('assembleDebug'))&&existsSync(apk)){const out=join(root,'artifacts');mkdirSync(out,{recursive:true});const name=`DragonNovel-Android-${JSON.parse(readFileSync(join(root,'package.json'),'utf8')).version}-debug.apk`;copyFileSync(apk,join(out,name));writeFileSync(join(out,'SHA256SUMS.txt'),`${createHash('sha256').update(readFileSync(apk)).digest('hex')}  ${name}\n`);console.log(`APK: ${join(out,name)}`);}
