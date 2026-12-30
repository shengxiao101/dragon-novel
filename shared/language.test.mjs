import {test} from 'node:test'
import assert from 'node:assert/strict'
import {chooseLanguage,getLanguage,languages,setLanguage,subscribeLanguage,t} from './language.mjs'
import messages from './messages.json' with {type:'json'}

test('saved language overrides locale, language regions and scripts are recognized',()=>{
  for (const locale of ['zh-Hant','zh-TW','zh-HK','zh-MO','zh-Hant-TW','zh_HK']) assert.equal(chooseLanguage(null,locale),'zh-TW')
  for (const locale of ['zh','zh-Hans-CN','zh-SG']) assert.equal(chooseLanguage('bad',locale),'zh-CN')
  for (const locale of ['fr-FR','en-US','es','ja-JP','ko','']) assert.equal(chooseLanguage(null,locale),'en')
  assert.equal(chooseLanguage('zh-TW','en-US'),'zh-TW')
})

test('live switches preserve titles, substitutions, macros and unknown keys',()=>{
  const changes=[]
  const unsubscribe=subscribeLanguage(()=>changes.push(getLanguage()))
  const title='我的书架 {{user}} $& {1}'
  const original=getLanguage()
  try {
    for (const [code,brand] of [['zh-CN','龙娘代写'],['zh-TW','龍娘代寫'],['en','Dragon Novel']]){
      setLanguage(code)
      assert.equal(t('龙娘代写'),brand)
      assert.equal(t(title),title)
      assert.ok(t('编辑世界书 {0}',title).endsWith(title))
      assert.ok(t('{{user}} 对应人物').includes('{{user}}'))
      const count=changes.length
      setLanguage(code)
      setLanguage('unknown')
      assert.equal(changes.length,count)
    }
    assert.deepEqual(changes.slice(-2),['zh-TW','en'])
  } finally { unsubscribe();setLanguage(original) }
})

test('both translations preserve every placeholder and macro',()=>{
  const slots=text=>(text.match(/\{\{\w+\}\}|\{\d+\}/g)??[]).sort()
  for(const [source,translations] of Object.entries(messages)){
    assert.equal(translations.length,languages.length-1)
    for(const value of translations){
      assert.ok(value.length>0,source)
      assert.deepEqual(slots(value),slots(source),source)
    }
  }
})
