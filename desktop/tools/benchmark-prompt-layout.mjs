import {performance} from 'node:perf_hooks'
import {mkdtempSync,readdirSync,statSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,relative,isAbsolute} from 'node:path'
import assert from 'node:assert/strict'
import {createPromptSnapshot,compilePrompt,buildMacroEnvironment} from '../packages/prompt-compiler/index.mjs'
import {createRevision} from '../packages/novel-domain/legacy/src/compat/preset-revision.js'
import {createWorkflowStore} from '../packages/project-store/index.mjs'
import {saveCompiledRequest,compiledWire} from '../packages/novel-domain/legacy/src/host/compiled-workflow-request.js'

// Neutral synthetic data only: mirrors the chapter 32–43 window without loading
// or copying any user's novel, credentials or saved provider requests.
const root=mkdtempSync(join(tmpdir(),'dragon-layout-benchmark-'))
try{
 const store=createWorkflowStore(root),revision=createRevision({sourceName:'benchmark.json',rawText:JSON.stringify({prompts:[{identifier:'main',role:'user',content:'采用连贯的调查叙事。'},{identifier:'rule',role:'system',content:'遵守正式资料与当前任务。'},{identifier:'chatHistory',marker:true}]})})
 const environment=buildMacroEnvironment({time:'2026-10-28T00:00:00Z',randomSeed:42})
 const chapters=Array.from({length:42},(_,i)=>({id:`volume-01-chapter-${i+1}`,number:i+1,volume:'volume-01',type:'prose',version:'v1',content:`第${i+1}章的航海调查。`+'守望者根据航海记录追查灯塔来信的来源。'.repeat(150)}))
 const measurements=[];let previous,previousFiles=0,previousBytes=0
 for(let number=32;number<=43;number++){
  const sources={global:[{id:'book',title:'全书基线',version:'v1',content:'港城的长期规划与航海规则。'.repeat(1800)}],world:[],volume:[],memories:[],previousProse:chapters.slice(0,30),currentProse:chapters.slice(30,number-1),excluded:[],warnings:[]}
  const snapshot=createPromptSnapshot({kind:'prose',volume:'volume-01',number,mode:'generate'},{sources})
  const options={revision,environment,profile:{protocol:'chat-completion',model:'offline',contextLimit:262144,outputReserve:8192},outputLimit:8192}
  const start=performance.now(),current=compilePrompt(snapshot,options),compileMs=performance.now()-start
  const old=compilePrompt(snapshot,{...options,profile:{...options.profile,promptLayoutVersion:2}})
  assert.equal(current.ok,true);assert.equal(old.ok,true)
  const saved=saveCompiledRequest(store,{fingerprint:`neutral:${number}`,wire:current.wire,diagnostics:{compiledContext:{blocks:current.contextAudit.blocks},worldbookTrace:current.contextAudit.worldbookTrace}})
  assert.deepEqual(compiledWire(store,saved.record),current.wire)
  const folder=join(root,'.novel-workshop/workflow-v2/compiled-blocks'),files=readdirSync(folder),bytes=files.reduce((n,file)=>n+statSync(join(folder,file)).size,0)
  let equalLeadingMessages=0
  if(previous){assert.deepEqual(previous.wire.messages[0],current.wire.messages[0]);while(equalLeadingMessages<previous.wire.messages.length&&JSON.stringify(previous.wire.messages[equalLeadingMessages])===JSON.stringify(current.wire.messages[equalLeadingMessages]))equalLeadingMessages++;assert.ok(files.length-previousFiles<=2)}
  measurements.push({number,compileMs:Math.round(compileMs*100)/100,inputEstimate:current.budget.inputActual,legacyFirstSystemCharacters:[...old.wire.messages[0].content].length,firstSystemCharacters:[...current.wire.messages[0].content].length,messages:current.wire.messages.length,equalLeadingMessages,newContentObjects:files.length-previousFiles,newContentBytes:bytes-previousBytes,manifestBytes:Buffer.byteLength(JSON.stringify(saved.record))})
  previous=current;previousFiles=files.length;previousBytes=bytes
 }
 console.log(JSON.stringify({synthetic:true,realModelRequests:0,userDataChanged:false,measurements},null,2))
}finally{
 const rel=relative(realpathSync(tmpdir()),realpathSync(root));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100})
}
