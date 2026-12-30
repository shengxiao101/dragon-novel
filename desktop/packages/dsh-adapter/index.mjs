import {createPromptSnapshot,compilePrompt} from '../novel-domain/legacy/src/host/unified-prompt-builder.js'
/** Optional host seam. The installed DSH plugin is deliberately not modified. */
export function createHostPromptAdapter({collectSources,resolveConfiguration}){
 if(typeof collectSources!=='function'||typeof resolveConfiguration!=='function')throw Error('宿主必须提供资料与配置解析器')
 return async function compile(input){const [sources,configuration]=await Promise.all([collectSources(input),resolveConfiguration(input)]);const {generalGenerationRules,skills,...options}=configuration;const snapshot=createPromptSnapshot(input,{sources,generalGenerationRules,skills});return compilePrompt(snapshot,options)}
}
