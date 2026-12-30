import test from 'node:test'
import assert from 'node:assert/strict'
import {createProseProgress} from '../packages/workflow-runtime/prose-progress.mjs'
const delay=ms=>new Promise(r=>setTimeout(r,ms))
const input={auditJobId:'job',kind:'prose',volume:'volume-01',number:14}

test('reasoning status resets on reconnect and on first text without changing the validation preview',async()=>{
 const events=[],channel=createProseProgress({interval:5,emit:e=>events.push(e.data)})
 try{
  for(const validation of [false,true]){
   const stream=channel.begin('book',validation?{...input,kind:'prose-validation',validationInput:{text:'已完整生成。'}}:input)
   stream.chunk({reasoningStarted:true})
   assert.equal(events.at(-1).reasoning,true)
   stream.chunk({requestReset:true,reconnect:{attempt:1}})
   assert.equal(events.at(-1).reasoning,false)
   assert.equal(events.at(-1).text,validation?'已完整生成。':'')
   stream.chunk({reasoningStarted:true})
   stream.chunk({text:validation?'{"private":true}':'新一轮正文。'})
   await delay(20)
   assert.equal(events.at(-1).reasoning,false)
   assert.equal(events.at(-1).text,validation?'已完整生成。':'新一轮正文。')
   stream.end()
  }
  assert.doesNotMatch(JSON.stringify(events),/private/)
 }finally{channel.dispose()}
})

test('superseded progress cannot overwrite a newer task, and clear cannot resurrect a deleted view',async()=>{
 const events=[],channel=createProseProgress({interval:10,emit:e=>events.push(e)})
 try{
  const old=channel.begin('book',input);old.chunk({text:'旧任务未送出的片段。'})
  const nextInput={...input,auditJobId:'next',number:15},next=channel.begin('book',nextInput)
  old.end();assert.equal(channel.read({projectId:'book',jobId:'next',volume:'volume-01',number:15})?.active,true)
  next.chunk({text:'新任务待送出的片段。'});const count=events.length;channel.clear('book');next.end()
  await delay(25);assert.equal(events.length,count);assert.equal(channel.read({projectId:'book',jobId:'next',volume:'volume-01',number:15}),null)
 }finally{channel.dispose()}
})

test('a view callback starting the next session cannot be overwritten by the old end event',()=>{
 let channel,next
 channel=createProseProgress({emit:event=>{if(event.data.text==='旧任务正文。'&&event.data.active)next=channel.begin('book',{...input,auditJobId:'next',number:15})}})
 try{const old=channel.begin('book',input);old.chunk({text:'旧任务正文。'});old.end();assert.ok(next);assert.equal(channel.read({projectId:'book',jobId:'next',volume:'volume-01',number:15})?.active,true)}finally{channel.dispose()}
})

test('preview streams on its own timer, batches dense frames, and retains a readable tail',async()=>{
  const events=[],channel=createProseProgress({interval:20,emit:e=>events.push(e)})
  try{
    const stream=channel.begin('book',input)
    for(let i=0;i<1000;i++)stream.chunk({text:'字',usage:{output_tokens:i}})
    assert.equal(events.length,1)
    await delay(35)
    assert.equal(events.length,2);assert.equal(events[1].data.text,'字'.repeat(1000))
    assert.equal(channel.read({projectId:'book',jobId:'job',volume:'volume-01',number:14}).text.length,1000)
    assert.equal(channel.read({projectId:'book',jobId:'other',volume:'volume-01',number:14}),null)
    stream.end();assert.equal(events.at(-1).data.active,false)
  }finally{channel.dispose()}
})

test('reasoning, partial openers, refusal and validator JSON never appear in prose progress',async()=>{
  const events=[],channel=createProseProgress({interval:10,emit:e=>events.push(e)})
  try{
    const stream=channel.begin('book',input)
    for(const text of ['<thi','nk>私有推理','</think>\n```markdown\n','<pre','write>构思','</prewrite>\n正文开始。']){
      stream.chunk({text});await delay(20)
    }
    assert.equal(events.filter(e=>e.data.text).length,1)
    assert.equal(events.at(-1).data.text,'正文开始。')
    stream.chunk({text:'\n```'});stream.end()
    const validation=channel.begin('book',{...input,kind:'prose-validation'})
    validation.chunk({text:'{"protocol":"prose-validation-v1","text":"内部校验"}'})
    validation.end()
    assert.equal(events.at(-1).data.text,'正文开始。');assert.equal(events.at(-1).data.stage,'validated')
    const refused=channel.begin('book',input);refused.chunk({text:'我无法为你创作本章。'});refused.end()
    assert.equal(events.at(-1).data.text,'')
    const filtered=channel.begin('book',input);filtered.chunk({text:'未完成的响应'});filtered.end({code:'CONTENT_FILTER'})
    assert.equal(events.at(-1).data.text,'')
    const revised=channel.begin('book',{...input,kind:'prose-validation',validationInput:{text:'上一轮校验后已修订的正文。'}})
    assert.equal(events.at(-1).data.text,'上一轮校验后已修订的正文。');revised.end({code:'MODEL_REFUSAL'})
    assert.equal(events.at(-1).data.text,'上一轮校验后已修订的正文。')
  }finally{channel.dispose()}
})

test('reconnect resets the preview, partial tail survives failure, continuation stays intact',async()=>{
  const events=[],channel=createProseProgress({interval:10,emit:e=>events.push(e)})
  try{
    const stream=channel.begin('book',{...input,continuation:'原片段。'})
    stream.chunk({text:'旧连接。'});await delay(20)
    stream.chunk({requestReset:true});assert.equal(events.at(-1).data.text,'')
    stream.chunk({text:'新连接。'});stream.end(Error('断网'))
    assert.equal(events.at(-1).data.text,'原片段。新连接。');assert.equal(events.at(-1).data.stage,'failed')
    assert.ok(events.every((e,i)=>!i||e.sequence>events[i-1].sequence))
    assert.equal(channel.begin('book',{...input,kind:'prose-outline'}),null)
    const selection=channel.begin('book',{...input,selection:{text:'前中后',from:1,to:2}})
    selection.chunk({text:'替换'});selection.end();assert.equal(events.at(-1).data.text,'前替换后')
  }finally{channel.dispose()}
})

test('bracketed story openings are visible while the chapter is still streaming',async()=>{
  const events=[],channel=createProseProgress({interval:10,emit:e=>events.push(e)})
  try{
    const stream=channel.begin('book',input)
    stream.chunk({text:'['})
    await delay(20)
    assert.equal(events.at(-1).data.text,'')
    stream.chunk({text:'警报解除]\n雨声淹没了走廊。'})
    await delay(20)
    assert.equal(events.at(-1).data.text,'[警报解除]\n雨声淹没了走廊。')
    assert.equal(events.at(-1).data.active,true)
    stream.end()
  }finally{channel.dispose()}
})

test('a structured response remains hidden in the generation preview',async()=>{
  const events=[],channel=createProseProgress({interval:10,emit:e=>events.push(e)})
  try{
    const stream=channel.begin('book',input)
    stream.chunk({text:'```text\n{ '});await delay(20)
    assert.equal(events.at(-1).data.text,'')
    stream.chunk({text:'"protocol":"prose-validation-v1","text":"内部校验"}\n```'});stream.end()
    assert.equal(events.at(-1).data.text,'')
    const json=channel.begin('book',input)
    json.chunk({text:'```json\n[{"field":"内部校验"}]\n```'});json.end()
    assert.equal(events.at(-1).data.text,'')
  }finally{channel.dispose()}
})

test('closing cancels all pending display timers and display callback errors cannot fail a model',async()=>{
  const channel=createProseProgress({interval:10,emit:()=>{throw Error('view disconnected')}})
  const stream=channel.begin('book',input);stream.chunk({text:'尾部'});channel.dispose()
  stream.end();await delay(20)
  assert.equal(channel.read({projectId:'book',jobId:'job',volume:'volume-01',number:14}),null)
})
