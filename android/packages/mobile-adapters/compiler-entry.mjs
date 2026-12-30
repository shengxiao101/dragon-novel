import {portraitPromptRequest,parsePortraitPrompt,portraitNeedsDetail} from '../../vendor/shared/packages/novel-domain/legacy/src/host/portrait-prompt.js';
import * as compiler from '../../vendor/shared/packages/prompt-compiler/index.mjs';
import {canonicalJson} from '../../vendor/shared/packages/prompt-compiler/src/lib/python-json.js';
import {utf8} from './utf8.mjs';
import {createHash} from './hash.mjs';
import {collectContextSources} from '../../vendor/shared/packages/prompt-compiler/src/host/unified-context-sources.js';
import {getProjectWorkflow,assertPreparationAllowed,assertProseAllowed,workflowError,preparationInputHash,preparationDependencies,attachMobileRefusals} from '../../vendor/shared/packages/prompt-compiler/src/host/volume-workflow-state.js';
import {creationOriginCard} from '../../vendor/shared/packages/prompt-compiler/src/lib/creation-origin.js';
import {parsePreparationCandidates} from '../../vendor/shared/packages/novel-domain/legacy/src/host/workflow-v2-candidates.js';
import {inspectPreparation} from '../../vendor/shared/packages/novel-domain/legacy/src/host/preparation-report.js';
import {usableBody,extractGeneratedProse} from '../../vendor/shared/packages/novel-domain/legacy/src/host/prose-validation-local.js';
import {responseRefusalCode} from '../../vendor/shared/packages/novel-contracts/model-response.mjs';
import {selectRewriteSource} from '../../vendor/shared/packages/novel-contracts/prose-rewrite.mjs';
import {domain} from './domain.mjs';
import {PARAMETER_SPECS} from '../../vendor/shared/packages/prompt-compiler/src/compat/preset-compile.js';
import {archiveFormat} from './archive-format.mjs';
export * from '../../vendor/shared/packages/prompt-compiler/index.mjs';
export function invoke(json,rawText){
 const input=JSON.parse(json);
 if(input.operation==='portrait-request')return JSON.stringify(portraitPromptRequest(input.job));
 if(input.operation==='portrait-result'){
  const {task}=input;
  const job={...task.dynamicPayload,instructions:task.instructions,mode:task.mode,renderSettings:task.portraitSettings};
  const raw=input.text.trim().replace(/^\x60{3}(?:json)?\s*/i,'').replace(/\s*\x60{3}$/,'');
  let value;
  try{value=JSON.parse(raw)}catch{return JSON.stringify({error:'立绘提示词格式不完整，原回复已保留在创作记录中'})}
  try{
   const result=parsePortraitPrompt(value,job);
   return JSON.stringify({...result,needsDetail:portraitNeedsDetail(result,job)});
  }catch(error){return JSON.stringify({error:error.message})}
 }
 if(input.operation==='worldbook-normalize'&&typeof rawText==='string')input.text=rawText;
 else if(input.operation==='worldbook-normalize')delete input.rawDigest;
 const archive=archiveFormat(input);if(archive!==null)return JSON.stringify(archive);
 const handled=domain(input);if(handled!==null)return JSON.stringify(handled);
 if(input.operation==='creation-origin')return JSON.stringify(creationOriginCard(input));
 if(input.operation==='preset-runtime-fields')return JSON.stringify({keys:['prompts','prompt_order','squash_system_messages',...new Set(Object.values(PARAMETER_SPECS).map(spec=>spec.presetKey))]});
 if(input.workflowSummaries===true&&(input.operation==='gate'||input.operation==='check-allowed'))attachMobileRefusals(input.runtime.prose);
 if(input.operation==='workflow-classify')return JSON.stringify({refused:input.texts.map(text=>!!responseRefusalCode(text)),hasText:input.texts.map(text=>!!text.trim())});
 if(input.operation==='gate')return JSON.stringify(getProjectWorkflow(input.project,input.runtime));
 if(input.operation==='check-allowed'){
  const {project,runtime,task}=input;
  if(task.kind!=='preparation')return JSON.stringify(assertProseAllowed(project,runtime,task));
  const phase=assertPreparationAllowed(project,runtime,task);
  const fromCharacterSource=input.allowCharacterSource===true&&task.phase==='P2'&&
   typeof task.sourceId==='string'&&task.sourceId.trim()&&['extract','adapt'].includes(task.mode);
  if(!phase.navigationAllowed&&!fromCharacterSource)throw workflowError('PHASE_LOCKED','请先保存并完成前一准备阶段');
  return JSON.stringify(phase);
 }
 if(input.operation==='phase-completion')return JSON.stringify({inputHash:preparationInputHash(input.project,input.volume,input.phase),dependencies:preparationDependencies(input.project,input.volume,input.phase)});
 if(input.operation==='sources')return JSON.stringify(collectContextSources(input.task,{project:input.project,runtime:input.runtime}));
 if(input.operation==='candidates')return JSON.stringify(parsePreparationCandidates(input.text,input.options));
 if(input.operation==='report')return JSON.stringify(inspectPreparation(input.text,input.options));
 if(input.operation==='rewrite-source')return JSON.stringify(selectRewriteSource(input.text,input.targetLength));
 if(input.operation==='prose-refusal')return JSON.stringify({code:responseRefusalCode(input.text)||null});
 if(input.operation==='prose-preview'){
  let text=extractGeneratedProse(input.text,{preserveTrailingWhitespace:true});
  if(/^\s*```[^\n]*$/.test(text)||/^\s*[<{\[]/.test(text)||/^\s*`{1,2}\s*$/.test(text)||responseRefusalCode(text))text='';
  text=text.replace(/^\s*```(?:text|markdown)?[ \t]*\r?\n/i,'').replace(/\r?\n```\s*$/,'');
  if(/^\s*[<{\[]/.test(text)||responseRefusalCode(text))text='';
  return JSON.stringify({text});
 }
 if(input.operation==='prose-result'){if(!usableBody(input.text,input.finish)){if(input.reportInvalid)return '{}';throw Error('模型未完整返回可用正文');}return JSON.stringify({text:extractGeneratedProse(input.text)});}
 if(input.operation==='snapshot')return JSON.stringify(compiler.createPromptSnapshot(input.input,{sources:input.sources}));
 if(input.operation==='compile-snapshot')return JSON.stringify(compiler.compilePrompt(compiler.createPromptSnapshot(input.input,{sources:input.sources}),input.options));
 if(input.operation==='hash')return JSON.stringify({canonical:canonicalJson(input.value),hash:createHash('sha256').update(canonicalJson(input.value)).digest('hex'),bytes:utf8(input.text??'').length});
 return JSON.stringify(compiler.compilePromptRequest(input));
}
