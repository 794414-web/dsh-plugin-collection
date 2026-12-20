import test from 'node:test'
import assert from 'node:assert/strict'
import {Readable} from 'node:stream'
import {EventEmitter} from 'node:events'
import {apply} from './index.js'

function compactionHost(t, attempts, config={}) {
  const events=new EventEmitter(), disposers=[], requests=[]
  const ctx={on:events.on.bind(events),effect:f=>disposers.push(f()),inject:()=>{},
    llm:{stream(options) {
      const handlers=events.listeners('llm/stream')
      let index=0
      const dispatch=()=>{
        const handler=handlers[index++]
        if (!handler) { requests.push(options); return attempts(requests.length,options) }
        let called=false
        return handler(options,()=>{assert.equal(called,false);called=true;return dispatch()})
      }
      return dispatch()
    }}}
  apply(ctx,{delaysSeconds:[1,1],...config})
  t.after(()=>disposers.forEach(fn=>fn()))
  return {ctx,requests,dispose:()=>disposers.forEach(fn=>fn())}
}
function requestHost(t) {
  const disposers=[], appended=[]
  let handler
  const agent={id:'agent',session:{append:(...event)=>appended.push(event)}}
  const ctx={
    on:(name,fn)=>{if(name==='agent/request-error')handler=fn;return()=>{}},
    effect:fn=>disposers.push(fn()), inject:()=>{}, agents:{get:()=>agent}
  }
  apply(ctx)
  t.after(()=>disposers.forEach(dispose=>dispose()))
  return {agent,appended,request:(payload,next=()=>Promise.resolve())=>handler(payload,next)}
}
const failed={type:'finish',reason:{kind:'error',failure:{code:'PI_AI_ERROR',message:'upstream_error: Upstream request failed'}}}
const complete={type:'finish',reason:{kind:'stop'}}
const text=value=>({type:'text-delta',index:0,text:value})
async function collect(stream) { const chunks=[]; for await (const chunk of stream) chunks.push(chunk); return chunks }
async function advance(t) {
  for(let i=0;i<30;i++) await Promise.resolve()
  t.mock.timers.tick(2000)
  for(let i=0;i<30;i++) await Promise.resolve()
}

test('compaction retries transient failure without leaking partial summary or changing request',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const host=compactionHost(t,async function*(n){yield text(n===1?'discard':'checkpoint');yield n===1?failed:complete})
  const options={provider:'original',model:'same',purpose:'compaction',messages:[{role:'user',content:[]}],signal:new AbortController().signal}
  const result=collect(host.ctx.llm.stream(options))
  await advance(t)
  assert.deepEqual(await result,[text('checkpoint'),complete])
  assert.equal(host.requests.length,2)
  assert.deepEqual({...host.requests[1],signal:options.signal},options)
  assert.equal(host.requests[1].messages,options.messages)
})

test('every compaction API failure retries every two seconds regardless of status, cap, or Retry-After',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const failures=[401,429,502,503].map((status,index)=>({...failed,reason:{...failed.reason,failure:{status,code:`HTTP_${status}`,...(index===1?{providerRetryAfterMs:60000}:{})}}}))
  const host=compactionHost(t,async function*(n,options){
    if(options.purpose!=='compaction'){yield failed;return}
    if(n<=failures.length){yield text(`discard-${n}`);yield failures[n-1]}
    else {yield text('checkpoint');yield complete}
  },{maxRetries:1})
  const result=collect(host.ctx.llm.stream({provider:'p',model:'m',purpose:'compaction'}))
  for(let n=1;n<=failures.length;n++){
    await advance(t)
    assert.equal(host.requests.length,n+1,`HTTP ${failures[n-1].reason.failure.status} should retry after exactly two seconds`)
  }
  assert.deepEqual(await result,[text('checkpoint'),complete])
  assert.equal(host.requests.length,failures.length+1)
  const ordinary=await collect(host.ctx.llm.stream({provider:'p',model:'m'}))
  assert.deepEqual(ordinary,[failed]);assert.equal(host.requests.length,failures.length+2)
})

test('all agent request failures retry indefinitely every two seconds until success; stop cancels',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const host=requestHost(t), turnSignal=new AbortController()
  const base={agent:host.agent,turn:35,step:4,provider:'api',signal:turnSignal.signal}
  const failures=[
    {status:401,code:'INVALID_API_KEY'},
    {status:429,code:'RATE_LIMIT',providerRetryAfterMs:60000},
    {status:502,code:'BAD_GATEWAY'},
    {status:503,code:'UNAVAILABLE'},
    {status:404,code:'MODEL_INVALID'},
  ]
  let delegated=0
  for(const failure of failures){
    let settled=false
    const pending=host.request({...base,failure},()=>{delegated++;return undefined}).then(value=>{settled=true;return value})
    for(let i=0;i<20;i++) await Promise.resolve()
    assert.equal(settled,false)
    t.mock.timers.tick(1999)
    for(let i=0;i<20;i++) await Promise.resolve()
    assert.equal(settled,false)
    t.mock.timers.tick(1)
    for(let i=0;i<20;i++) await Promise.resolve()
    assert.deepEqual(await pending,{kind:'retry'})
  }
  assert.equal(delegated,0,'retry-all handler must run before native retry policy')
  const retryEvents=host.appended.filter(([name])=>name==='llm/retry').map(([,data])=>data)
  assert.deepEqual(retryEvents.map(event=>event.delayMs),Array(failures.length).fill(2000))
  assert.equal(new Set(retryEvents.map(event=>event.retryId)).size,1)
  const stopSignal=new AbortController()
  const stopped=host.request({...base,signal:stopSignal.signal,failure:{code:'unknown',message:'unclassified API failure'}})
  for(let i=0;i<20;i++) await Promise.resolve()
  stopSignal.abort()
  assert.equal(await stopped,undefined)
})

test('compaction waiting respects stop and disposal',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  for(const stop of ['abort','dispose']) {
    const host=compactionHost(t,async function*(){yield failed})
    const controller=new AbortController()
    const result=collect(host.ctx.llm.stream({provider:'p',purpose:'compaction',signal:controller.signal}))
    for(let i=0;i<30;i++) await Promise.resolve()
    if(stop==='abort') controller.abort();else host.dispose()
    await assert.rejects(result,{name:'AbortError'})
    t.mock.timers.tick(10000)
    assert.equal(host.requests.length,1)
  }
})

test('compaction ignores Retry-After and legacy caps while respecting disable, stop, and thrown middleware errors',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const delayed={...failed,reason:{...failed.reason,failure:{...failed.reason.failure,providerRetryAfterMs:5000}}}
  let count=0
  const host=compactionHost(t,async function*(){
    if(++count<=2) yield delayed
    else yield complete
  },{maxRetries:1})
  const result=collect(host.ctx.llm.stream({purpose:'compaction',provider:'p'}))
  await advance(t)
  assert.equal(host.requests.length,2,'Retry-After does not stretch the fixed two-second delay')
  await advance(t)
  assert.deepEqual(await result,[complete]);assert.equal(host.requests.length,3,'legacy retry caps are ignored')
  const disabled=compactionHost(t,async function*(){yield failed},{enabled:false})
  assert.deepEqual(await collect(disabled.ctx.llm.stream({purpose:'compaction'})),[failed])
  assert.equal(disabled.requests.length,1)
  const error=new Error('middleware failed')
  const thrown=compactionHost(t,async function*(){throw error})
  await assert.rejects(collect(thrown.ctx.llm.stream({purpose:'compaction'})),e=>e===error)
  assert.equal(thrown.requests.length,1)
})

test('host settings, pending continuation, owner cancellation and cleanup',async t=>{
  const events=new EventEmitter(), disposers=[]
  const route={provider:'test',model:'demo'}
  const session={id:'demo',header:{},requestContext:()=>route}
  const agent={session,model:{current:()=>route},inbox:{hasPending:false},status:'idle'}
  let handler, saved={delaysSeconds:[1],maxRetries:5,spacingSeconds:3}
  const ctx={on:events.on.bind(events),effect:f=>disposers.push(f()),inject:(_,fn)=>fn(ctx),agents:{get:()=>agent},fiber:{entry:{}},
    get:()=>({edit:async(_,fn)=>{saved=fn(saved)}}),webServer:{register:r=>{handler=r.handler}}}
  apply(ctx,saved)
  t.after(()=>disposers.forEach(fn=>fn()))
  async function request(body,status=200,kind='owner') {
    const req=Readable.from([Buffer.from(JSON.stringify(body??{}))]);req.method=body?'POST':'GET'
    req.headers={'x-stream-recovery':'1','content-type':'application/json','sec-fetch-site':'same-origin'}
    let data
    await handler(req,{writeHead:s=>assert.equal(s,status),end:s=>{data=JSON.parse(s)}},{principal:{kind}})
    return data
  }
  await request(null,403,'guest')
  await request({action:'update',patch:{maxRetries:11}},400)
  await request({action:'update',patch:{resumeSeconds:20}})
  assert.equal(saved.resumeSeconds,20)
  assert.equal(Object.hasOwn(saved,'delaysSeconds'),false)
  assert.equal(Object.hasOwn(saved,'maxRetries'),false)
  assert.equal(Object.hasOwn(saved,'spacingSeconds'),false)
  const emit=(type,data)=>events.emit('session/event',session,{type,data})
  emit('turn/start',{turn:2});emit('user/message',{source:{kind:'user'}})
  emit('turn/end',{turn:2,reason:{kind:'error',error:{message:'gateway_concurrency_limit'}}})
  assert.equal((await request()).pending.length,1)
  const result=await request({action:'cancel'})
  assert.equal(result.pending.length,0);assert.equal(result.history[0].kind,'resume-cancelled')
})
