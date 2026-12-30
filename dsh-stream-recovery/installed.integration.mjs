// In-memory session, real installed DSH AgentLoop + native retry executor.
// Run via the DSH Electron executable, never a profile or a live provider.
import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import * as recovery from './index.js'
import manifest from './package.json' with {type:'json'}

assert.ok(process.env.DSH_INSTALL_DIR, 'Use the installed DSH runtime')
const installed=createRequire(resolve(process.env.DSH_INSTALL_DIR,'package.json'))
const load=name=>import(pathToFileURL(installed.resolve('@deepseek-ai/'+name)).href)
const {Context}=await load('cordis')
const {LlmRuntime,LlmAdapter,createUserMessage}=await load('dsh-llm')
const {checkSessionLog}=await load('dsh-session')
const {SessionDataService,ArraySessionData}=await load('dsh-session-data')
const {SessionStore}=await load('dsh-session-store')
const {SessionProjectionRegistry}=await load('dsh-session-projection')
const {AgentRegistry}=await load('dsh-agent')
const {SystemPrompt}=await load('dsh-system-prompt')
const {ToolsService}=await load('dsh-tools')
const {AgentLoop}=await load('dsh-agent-loop')

class MemoryData extends SessionDataService {
  async createData(header,{seed,inheritedEventCount,signal}) {
    signal?.throwIfAborted()
    return new ArraySessionData(checkSessionLog(header.id,header,seed,inheritedEventCount,'snapshot'),this)
  }
  async open(){assert.fail('Never load existing sessions')}
}

test('installed Cordis releases the owner route before a second activation',async t=>{
  const ctx=new Context(), routes=new Map()
  t.after(()=>ctx.fiber.dispose())
  ctx.provide('llm',{})
  ctx.provide('agents',{})
  ctx.provide('webServer',{register(route){
    assert.equal(routes.has(route.path),false)
    routes.set(route.path,route)
    return ()=>{routes.delete(route.path)}
  }})
  for(let i=0;i<2;i++) {
    const fiber=await ctx.plugin(recovery,{})
    assert.equal(routes.size,1)
    assert.equal([...routes.values()][0].auth,'required')
    await fiber.dispose()
    assert.equal(routes.size,0,'a disposed panel must not serve stale data')
  }
})

test('installed loop: success, transient recovery, exhausted cap and abort with native always policy',
  {timeout:15000},async t=>{
    const ctx=new Context(), provider='recovery-offline', calls=[]
    const outage={kind:'error',failure:{code:'SERVER',status:503,message:'offline outage'}}
    const stop={kind:'stop'}, aborted={kind:'aborted',failure:{code:'TIMEOUT',message:'timeout'}}
    const script=[stop,outage,stop,outage,outage,aborted]
    let handle,api
    t.after(async()=>{try {await handle?.dispose()} finally {await ctx.fiber.dispose()}})
    class Offline extends LlmAdapter {
      providerRetryPolicy(){return {mode:'always',initialDelayMs:1,maxDelayMs:1,jitterRatio:0}}
      async resolveModel(provider,id){return {provider,id,name:id,inputModalities:['text'],context:{contextWindow:100000}}}
      async *stream(options){
        const reason=script[calls.length]
        calls.push(options.provider)
        assert.ok(reason,'unexpected extra attempt')
        if(reason===stop){
          yield {type:'block-start',index:0,blockType:'text'}
          yield {type:'text-delta',index:0,text:'ok'}
          yield {type:'block-end',index:0,block:{type:'text',text:'ok'}}
        }
        yield {type:'finish',reason}
      }
    }
    for(const plugin of [MemoryData,SessionStore,SessionProjectionRegistry,LlmRuntime,AgentRegistry]) await ctx.plugin(plugin)
    ctx.llm.registerAdapter([provider],new Offline())
    ctx.provide('webServer',{register(route){api=route.handler;return ()=>{api=undefined}}})
    await ctx.plugin(SystemPrompt,{includeHarnessIdentity:false,includeRuntimeContext:false})
    for(const plugin of [ToolsService,await load('dsh-tool-registry-native'),AgentLoop,await load('dsh-llm-retry')]) await ctx.plugin(plugin,{})
    await ctx.plugin(recovery,{maxRetries:1})
    handle=await ctx.agents.create({sessionId:randomUUID(),agentOptions:{provider,model:'offline',maxTokens:128}})
    const {agent}=handle
    for(const [i,count] of [1,3,5,6].entries()) {
      agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:`test ${i}`}]}))
      await agent.whenIdle()
      assert.equal(calls.length,count)
    }
    const events=type=>agent.session.snapshotEvents().filter(e=>e.type===type).map(e=>e.data)
    assert.deepEqual(events('turn/end').map(e=>e.reason.kind),['completed','completed','error','error'])
    assert.equal(events('assistant/message').length,2)
    assert.equal(events('llm/retry-started').length,2)
    assert.deepEqual(events('llm/retry').map(e=>[e.provider,e.mode,e.retry]),[[provider,'normal',1],[provider,'normal',1]])
    let snapshot
    await api({method:'GET'},{writeHead:status=>assert.equal(status,200),end:s=>{snapshot=JSON.parse(s)}},{principal:{kind:'owner'}})
    assert.equal(snapshot.version,manifest.version)
    assert.deepEqual(snapshot.pending,[])
    assert.deepEqual(snapshot.history.map(e=>e.kind),['exhausted','retry','recovered','retry'])
  })
