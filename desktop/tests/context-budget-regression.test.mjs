import test from 'node:test'
import assert from 'node:assert/strict'
import {createPromptSnapshot,compilePrompt,buildMacroEnvironment} from '../packages/prompt-compiler/index.mjs'
import {createRevision} from '../packages/novel-domain/legacy/src/compat/preset-revision.js'

const revision=createRevision({sourceName:'budget-regression.json',rawText:JSON.stringify({prompts:[],prompt_order:[]})})
const options={revision,environment:buildMacroEnvironment({time:'2026-10-27T00:00:00.000Z',randomSeed:31}),profile:{model:'budget-test',protocol:'chat-completion',contextLimit:131072,outputReserve:8192},outputLimit:8192}
const sources=(text)=>({global:[],world:[],volume:[],memories:[],previousProse:[{id:'previous-prose',version:'1',title:'前文',content:text,type:'prose',volume:'volume-01',number:1}],currentProse:[],excluded:[],warnings:[],position:{volume:'volume-01',chapter:31,unit:3,index:2}})

test('long chapter 31 estimate is not rejected only because of confidence margin',()=>{
  const snapshot=createPromptSnapshot({kind:'prose',volume:'volume-01',number:31,targetLength:2500,mode:'generate'},{sources:sources('海'.repeat(127000))})
  const result=compilePrompt(snapshot,options)
  assert.ok(result.budget.inputActual<result.budget.inputBudget)
  assert.equal(result.blocked,false)
  assert.equal(result.budget.withinLimit,true)
  assert.ok(result.budget.safetyMarginTokens<=8192)
})

test('a genuinely over-budget request remains blocked',()=>{
  const snapshot=createPromptSnapshot({kind:'prose',volume:'volume-01',number:31,targetLength:2500,mode:'generate'},{sources:sources('海'.repeat(160000))})
  const result=compilePrompt(snapshot,options)
  assert.ok(result.budget.inputActual>result.budget.inputBudget)
  assert.equal(result.blocked,true)
  assert.equal(result.budget.withinLimit,false)
})
