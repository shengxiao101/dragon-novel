import {createHash} from 'node:crypto'
import {createWriteStream} from 'node:fs'
import {access,chmod,lstat,mkdir,mkdtemp,rename,rm,readFile} from 'node:fs/promises'
import {constants} from 'node:fs'
import {basename,dirname,isAbsolute,join} from 'node:path'
import {spawn,execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {pipeline} from 'node:stream/promises'
import {pathToFileURL} from 'node:url'

export const kind=process.platform==='linux'?
  (process.env.APPIMAGE?'appimage':'archive'):(process.env.PORTABLE_EXECUTABLE_FILE?'portable':'setup')

export async function download(asset,destination,request) {
  const response=await request(asset.url,{credentials:'omit',signal:AbortSignal.timeout(600000)})
  if(!response.ok||!response.body)throw Error('Download failed')
  const hash=createHash('sha256')
  let count=0
  await pipeline(response.body,async function*(stream){
    for await(const chunk of stream) {
      count+=chunk.length
      if(count>asset.size)throw Error('Oversized asset')
      hash.update(chunk)
      yield chunk
    }
  },createWriteStream(destination,{flags:'wx',mode:0o600}))
  if(count!==asset.size||hash.digest('hex')!==asset.hash)throw Error('Invalid update')
}

// Fixed script. No user values are parsed as commands. The portable launcher
// may still hold its executable while it removes the unpacked application.
export const windowsHelper=String.raw`
$ErrorActionPreference = 'Stop'
$old = $env:DRAGON_OLD
$file = $env:DRAGON_UPDATE
$backup = $file + '.previous'
$process = Get-Process -Id $env:DRAGON_PID -ErrorAction SilentlyContinue
if ($process -and !$process.WaitForExit(60000)) { exit 1 }
try {
  if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $env:DRAGON_HASH) { throw 'Invalid update' }
  if ($env:DRAGON_KIND -eq 'setup') {
    $installer = Start-Process -FilePath $file -ArgumentList '/S','--updated','--force-run' -Wait -PassThru
    if ($installer.ExitCode -ne 0) { throw 'Install failed' }
  } else {
    for ($i=0; $i -lt 100; $i++) {
      try { [IO.File]::Replace($file,$old,$backup); break }
      catch [IO.IOException] { if ($i -eq 99) { throw }; Start-Sleep -Milliseconds 300 }
    }
    Start-Process -FilePath $old
    $launched = $true
  }
} catch {
  if (Test-Path -LiteralPath $backup) { [IO.File]::Replace($backup,$old,$null) }
  if (Test-Path -LiteralPath $old) { Start-Process -FilePath $old }
  Add-Type -AssemblyName System.Windows.Forms
  [void][System.Windows.Forms.MessageBox]::Show('Update failed. Please download the latest release from GitHub.', 'Dragon Novel')
} finally {
  # Retry transient file locks. Never remove a backup needed for recovery.
  for ($i=0; $i -lt 6; $i++) {
    try {
      if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -ErrorAction Stop }
      if ($launched -and (Test-Path -LiteralPath $backup)) { Remove-Item -LiteralPath $backup -ErrorAction Stop }
      [IO.Directory]::Delete([IO.Path]::GetDirectoryName($file))
      break
    } catch { Start-Sleep -Milliseconds 300 }
  }
}
`
async function startHelper(file,old,hash) {
  const env={...process.env,DRAGON_OLD:old,DRAGON_UPDATE:file,DRAGON_PID:String(process.pid),DRAGON_KIND:kind,DRAGON_HASH:hash}
  for(const k of Object.keys(env))if(k.startsWith('PORTABLE_EXECUTABLE_'))delete env[k]
  const helper=spawn(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoLogo','-NonInteractive','-NoProfile','-Command',windowsHelper],{
      detached:true,stdio:'ignore',env,windowsHide:true,cwd:dirname(old)
    })
  await new Promise((resolve,reject)=>{helper.once('error',reject);helper.once('spawn',resolve)})
  helper.unref()
}

async function prepareLinux(file,old,stage) {
  if(kind==='appimage'){
    await chmod(file,0o755)
    return file
  }
  // Only replace the application's own directory, never a generic bin directory.
  if(basename(process.execPath)!=='dragon-novel'||!isAbsolute(old)||old==='/'||
      !/^DragonNovel-Linux-[\w.-]+-x64$/.test(basename(old)))throw Error('Unsupported installation path')
  const extracted=join(stage,'app')
  await mkdir(extracted)
  await promisify(execFile)('/usr/bin/tar',['-xzf',file,'--no-same-owner','--no-same-permissions','--strip-components=1','-C',extracted],{timeout:120000})
  await access(join(extracted,'dragon-novel'),constants.X_OK)
  await access(join(extracted,'resources','app.asar'),constants.R_OK)
  return extracted
}

export async function stageUpdate({app,root,input,request,confirm,isIdle,commit,stop}) {
  if(!app.isPackaged||process.env.DRAGON_DEV_URL||process.arch!=='x64'||!['linux','win32'].includes(process.platform))
    return '请在正式安装包中使用自动更新'
  const {DEFAULT_REPOSITORY,latest,repository}=await import(pathToFileURL(join(root,'dist/updates.mjs')).href)
  const {repo:fixed}=JSON.parse(await readFile(join(root,'dist/release.json'),'utf8'))
  const repo=repository(fixed)||DEFAULT_REPOSITORY
  if(!repo||repo!==input.repo)throw Error('Invalid source')
  if(!await isIdle())return '请先保存修改并等待创作结束'
  const asset=await latest(repo,kind,app.getVersion(),request)
  if(!asset||asset.version!==input.version||asset.hash!==input.hash)throw Error('Release changed')
  if(!fixed&&!await confirm(repo,asset.version))return '已取消更新'
  const old=({portable:process.env.PORTABLE_EXECUTABLE_FILE,setup:process.execPath,appimage:process.env.APPIMAGE,archive:dirname(process.execPath)})[kind]
  if(!isAbsolute(old)||(await lstat(old)).isSymbolicLink())throw Error('Invalid update path')
  if(kind==='setup' && /win-unpacked$/i.test(dirname(old)))return '请在正式安装包中使用自动更新'
  const parent=kind==='setup'?app.getPath('temp'):dirname(old)
  const stage=await mkdtemp(join(parent,'.dragon-update-'))
  const file=join(stage,asset.name)
  let handedOff=false
  try {
    await download(asset,file,request)
    const linux=process.platform==='linux'
    const replacement=linux?await prepareLinux(file,old,stage):null
    if(!await isIdle())return '请先保存修改并等待创作结束'
    commit()
    if(linux){
      const backup=join(stage,'previous')
      await rename(old,backup)
      try{
        await rename(replacement,old)
      }catch(e){
        try{await rename(backup,old)}catch{handedOff=true}
        throw e
      }
      // Keep the previous Linux installation intact for manual rollback.
      handedOff=true
      if(kind==='archive')await rm(file,{force:true}).catch(()=>{})
      app.relaunch({execPath:kind==='appimage'?old:process.execPath,args:[]})
    }else{
      await startHelper(file,old,asset.hash)
      handedOff=true
    }
    await stop()
    return ''
  }finally{
    if(!handedOff)await rm(stage,{recursive:true,force:true})
  }
}
