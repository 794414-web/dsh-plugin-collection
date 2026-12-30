import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import manifest from './package.json' with {type:'json'}
import {validate} from './recovery.js'

test('bundle settings and the chat shortcut register independently and stay idle until opened',()=>{
  // Exercise the module and registration contract only. There is no renderer,
  // DOM, timer, network, or active session available during registration.
  let module, dictionaries, activeLanguage='zh'
  const slots=new Map(), disposers=[]
  const source=readFileSync(new URL(manifest.exports['./client'],import.meta.url),'utf8')
  runInNewContext(source,{window:{__ModuleLoader__:{load:entry=>{module=entry}}}})
  assert.equal(module.id,manifest.name)
  const plugin=module.factory(name=>{assert.equal(name,'react');return Object.freeze({})})
  plugin.apply({
    effect:setup=>disposers.push(setup()),
    locale:{
      register(ns,dict){dictionaries=dict;return ()=>{dictionaries=undefined}},
      bind:()=>key=>dictionaries[activeLanguage][key]
    },
    slots:{
      inject(name,setup){disposers.push(setup());assert.ok(slots.has(name))},
      register(options,component){
        assert.equal(slots.has(options.name),false)
        slots.set(options.name,{options,component})
        return ()=>slots.delete(options.name)
      }
    }
  })
  assert.equal(slots.size,2)
  const config=slots.get('plugins.bundle.config'), dock=slots.get('conversation.composer.dock')
  assert.equal(config.options.key,manifest.name)
  assert.equal(config.component({view:'summary'}),null)
  assert.equal(dock.options.id,'local-stream-recovery-panel')
  assert.equal(dock.options.label(),'断流恢复')
  activeLanguage='en'
  assert.equal(dock.options.label(),'Stream recovery')
  for (const lang of ['zh','en']) {
    for (const key of [...Object.keys(validate()),'scope','save','saved','rejected','reload','denied','note']) {
      assert.ok(dictionaries[lang][key]?.trim(),`${lang}: ${key}`)
    }
  }
  for (const dispose of disposers.reverse()) dispose()
  assert.equal(slots.size,0)
  assert.equal(dictionaries,undefined)
})
