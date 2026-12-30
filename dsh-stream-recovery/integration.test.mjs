import test from 'node:test'
import assert from 'node:assert/strict'
import {Readable} from 'node:stream'
import {EventEmitter} from 'node:events'
import {apply} from './index.js'

function compactionHost(t, attempts, config={}) {
  const events=new EventEmitter(), disposers=[], requests=[]
  let handler
  const ctx={on:events.on.bind(events),effect:f=>disposers.push(f()),inject:(_,fn)=>fn(ctx),
    agents:{get:()=>undefined},webServer:{register:r=>{handler=r.handler;return ()=>{}}},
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
  const session={id:'demo'}
  const event=(type,data={})=>events.emit('session/event',session,{type,data:{turn:1,compactionId:'c1',...data}})
  async function snapshot() {
    let data
    await handler({method:'GET'},{writeHead:s=>assert.equal(s,200),end:s=>{data=JSON.parse(s)}},{principal:{kind:'owner'}})
    return data
  }
  return {ctx,requests,event,snapshot,stop:sessionIds=>events.emit('workspace/session-stop',{sessionIds}),dispose:()=>disposers.forEach(fn=>fn())}
}
function requestHost(t,config={},log=[]) {
  const disposers=[], appended=[], sent=[], events=new EventEmitter()
  let handler,api
  const route={provider:'api',model:'main'}
  function emit(type,data) {
    const event={type,data}
    log.push(event)
    events.emit('session/event',session,event)
  }
  const session={id:'agent',header:{},requestContext:()=>route,get seq(){return log.length},eventAt:i=>log[i],
    append(type,data){appended.push([type,data]);emit(type,data)}}
  const agent={id:session.id,session,status:'idle',inbox:{hasPending:false},followup:m=>sent.push(m),model:{current:()=>route}}
  const ctx={
    on:(name,fn,options)=>{if(name==='agent/request-finish'){assert.equal(options.prepend,true);handler=fn}else events.on(name,fn)},
    effect:fn=>disposers.push(fn()), inject:(_,fn)=>fn(ctx), agents:{get:id=>id===session.id?agent:undefined},webServer:{register:r=>{api=r.handler;return ()=>{}}}
  }
  apply(ctx,config)
  const dispose=()=>disposers.splice(0).forEach(fn=>fn())
  t.after(dispose)
  const base={agent,turn:35,step:4,config:route,signal:new AbortController().signal}
  const start=()=>{emit('turn/start',{turn:35});emit('step/start',{turn:35,step:4});emit('user/message',{source:{kind:'user'}})}
  const end=error=>emit('turn/end',{turn:35,reason:{kind:'error',error}})
  async function snapshot() {
    let data
    await api({method:'GET'},{writeHead:s=>assert.equal(s,200),end:s=>{data=JSON.parse(s)}},{principal:{kind:'owner'}})
    return data
  }
  return {agent,appended,sent,log,emit,start,end,dispose,snapshot,
    stop:sessionIds=>events.emit('workspace/session-stop',{sessionIds}),
    request:({failure,reason={kind:'error',failure},...payload},next=async()=>undefined)=>handler({...base,...payload,reason},next)}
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
  assert.deepEqual({...Object.fromEntries(Object.entries(host.requests[1])),signal:options.signal},options)
  assert.equal(JSON.stringify(host.requests[1]),JSON.stringify(options),'internal marker is never serialized')
  assert.equal(host.requests[1].messages,options.messages)
})

const compact={provider:'p',model:'m',purpose:'compaction',sessionId:'demo'}
const failureChunk=failure=>({type:'finish',reason:{kind:'error',failure}})

test('compaction stops after three retries and returns only the original terminal error',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const failures=[429,502,408,503].map(status=>failureChunk({status,code:`HTTP_${status}`,message:'private-request-body'}))
  const host=compactionHost(t,async function*(n,options){
    if(options.purpose!=='compaction'){yield failed;return}
    yield text(`discard-${n}`);yield failures[n-1]??complete
  },{maxRetries:10})
  host.event('compaction/start')
  const result=collect(host.ctx.llm.stream(compact))
  for(let n=1;n<=3;n++){
    await advance(t);assert.equal(host.requests.length,n+1)
  }
  await advance(t)
  assert.equal(host.requests.length,4,'no fifth API request')
  assert.deepEqual(await result,[failures[3]])
  host.event('compaction/end',{error:'private-request-body'})
  const state=await host.snapshot()
  assert.equal(state.pending.length,0)
  assert.deepEqual(state.history.map(r=>[r.kind,r.retry]),[['compact-failed',3],['compact-retry',3],['compact-retry',2],['compact-retry',1]])
  assert.equal(state.history[0].status,503);assert.equal(state.history[0].compactionId,'c1')
  assert.doesNotMatch(JSON.stringify(state),/private-request-body|discard-/)
  const ordinary=await collect(host.ctx.llm.stream({provider:'p',model:'m'}))
  assert.deepEqual(ordinary,[failed]);assert.equal(host.requests.length,5)
})

test('permanent or unrecognized compaction failures do not retry or expose raw text',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  for (const [error,category] of [
    [{code:'AUTH',status:401},'credentials'], [{code:'RATE_LIMIT',status:429,message:'insufficient_quota'},'quota'],
    [{code:'CONTEXT_WINDOW_EXCEEDED'},'context'], [{code:'MODEL_NOT_FOUND',status:404},'model'],
    [{code:'INVALID_REQUEST',status:400},'invalid'], [{code:'MISSING_CREDENTIAL'},'credentials'],
    [{code:'mystery'},'unknown'], [{code:'SERVER',status:503,providerRetryAfterMs:600000},'backoff'],
    [{code:'PIRTEN_DELIVERY_UNCERTAIN',status:503,message:'ECONNRESET'},'uncertain'],
    [{code:'SERVER',status:503,message:'session_turn_limit_exceeded'},'permanent'],
    [{code:'INVALID_REQUEST',status:503,message:'本站不支持上下文压缩'},'permanent']
  ]) {
    const last=failureChunk({message:'secret-should-never-be-in-panel',...error})
    const host=compactionHost(t,async function*(){yield text('unsafe');yield last})
    host.event('compaction/start')
    const result=collect(host.ctx.llm.stream(compact))
    await advance(t)
    assert.equal(host.requests.length,1,error.code)
    assert.deepEqual(await result,[last])
    host.event('compaction/end',{error:'private error'})
    const {history,pending}=await host.snapshot()
    assert.equal(history.length,1);assert.equal(history[0].category,category);assert.equal(history[0].retry,0)
    assert.equal(pending.length,0);assert.doesNotMatch(JSON.stringify(history),/secret-|private error|unsafe/)
  }
})

test('transient billing outage honors Retry-After and success clears the failed attempt',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const outage=failureChunk({status:503,code:'SERVER',message:'Billing service temporarily unavailable',providerRetryAfterMs:5000})
  const host=compactionHost(t,async function*(n){yield n===1?outage:complete})
  host.event('compaction/start')
  const result=collect(host.ctx.llm.stream(compact))
  await advance(t);await advance(t)
  assert.equal(host.requests.length,1)
  const {pending}=await host.snapshot();assert.equal(pending[0].until,5000)
  t.mock.timers.tick(1000);assert.deepEqual(await result,[complete])
  host.event('compaction/end')
  const state=await host.snapshot();assert.equal(state.pending.length,0)
  assert.equal(state.history.some(r=>r.kind==='compact-failed'),false)
})

test('a native image recovery inside one manual compaction cannot reset its retry allowance',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const image=failureChunk({code:'UNSUPPORTED_CONTENT',status:400,offloadImages:1,message:'input image problem'})
  const host=compactionHost(t,async function*(n){yield n===3?image:failed})
  host.event('compaction/start',{turn:null})
  const first=collect(host.ctx.llm.stream(compact))
  await advance(t);await advance(t)
  assert.deepEqual(await first,[image]);assert.equal(host.requests.length,3)
  const second=collect(host.ctx.llm.stream({...compact,messages:[]}))
  await advance(t);await advance(t)
  assert.equal(host.requests.length,5) // two initial requests with different inputs, three retries total
  assert.deepEqual(await second,[failed]);host.event('compaction/end',{turn:null,error:'error'})
  const {history}=await host.snapshot()
  assert.equal(history.filter(r=>r.kind==='compact-failed').length,1)
  assert.deepEqual(history.map(r=>r.retry),[3,3,2,1])
})

test('terminal summary validation errors are classified, not mistaken for successful checkpoints',async t=>{
  for (const [error,category] of [
    ['summary is not smaller than the shadowed content (100 >= 10)','notSmaller'],
    ['summarization produced no text summary content','emptySummary'],
    ['unknown middleware problem with private info','unknown']
  ]) {
    const host=compactionHost(t,async function*(){yield complete})
    host.event('compaction/start');await collect(host.ctx.llm.stream(compact));host.event('compaction/end',{error})
    const {history}=await host.snapshot()
    assert.equal(history[0]?.category,category);assert.doesNotMatch(JSON.stringify(history),/private info/)
  }
})

test('non-error finishes preserve the next decision and never spend a retry',async t=>{
  const host=requestHost(t)
  const downstream={kind:'retry',beforeResend:async()=>{}}
  for(const kind of ['stop','tool-calls','max-tokens']) {
    let calls=0
    assert.equal(await host.request({reason:{kind}},async()=>{calls++;return downstream}),downstream)
    assert.equal(calls,1)
  }
  assert.deepEqual(host.appended,[])
})

test('an aborted attempt cannot turn into an always-policy retry or a delayed followup',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const host=requestHost(t), failure={code:'TIMEOUT',message:'stream idle timeout'}
  host.start()
  assert.equal(await host.request({reason:{kind:'aborted',failure},retryPolicy:{mode:'always'}},()=>assert.fail('native retry')),undefined)
  host.end(failure)
  t.mock.timers.tick(300000)
  assert.deepEqual(host.appended,[]);assert.deepEqual(host.sent,[])
})

test('workspace stop cancels only listed chat and compaction backoffs',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const chat=requestHost(t), summary=compactionHost(t,async function*(){yield failed})
  chat.start()
  const reply=chat.request({failure:{code:'SERVER'}})
  const result=collect(summary.ctx.llm.stream(compact))
  for(let i=0;i<30;i++) await Promise.resolve()
  for(const host of [chat,summary]) {
    host.stop(['unrelated'])
    assert.equal((await host.snapshot()).pending.length,1)
    host.stop(['another','agent','demo'])
  }
  await assert.rejects(result,{name:'AbortError'})
  assert.equal(await reply,undefined)
  await advance(t)
  assert.equal(summary.requests.length,1)
  assert.deepEqual(chat.appended.map(([name])=>name),['llm/retry'])
  for(const host of [chat,summary]) assert.deepEqual((await host.snapshot()).pending,[])
})

test('specialized handlers receive overflow, image offload, relay refusals and turn limits once',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const host=requestHost(t)
  for(const failure of [
    {code:'CONTEXT_WINDOW_EXCEEDED',status:503},
    {code:'IMAGE_OFFLOAD_REQUIRED'}, {code:'SERVER',offloadImages:1},
    {code:'INVALID_REQUEST',status:400,message:'qq API error (400): {"code":"invalid_request_error","message":"本站不支持上下文压缩，请直接新开一个会话继续"}'},
    {code:'INVALID_REQUEST',message:'本站不支持上下文压缩'},
    {code:'session_turn_limit_exceeded',status:429}
  ]) {
    let delegated=0
    const decision={kind:'retry'}
    assert.equal(await host.request({failure},async()=>{delegated++;return decision}),decision)
    assert.equal(delegated,1)
    assert.equal(await host.request({failure}),undefined)
  }
  assert.deepEqual(host.appended,[])
})

test('permanent, unknown, uncertain and excessive backoff never start a request or a new turn',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const host=requestHost(t)
  for(const failure of [
    {status:401,code:'INVALID_API_KEY'}, {status:403,code:'SERVER'}, {status:402,code:'PAYMENT_REQUIRED'},
    {status:404,code:'MODEL_INVALID'}, {status:400,code:'INVALID_REQUEST'}, {status:429,code:'RATE_LIMIT',message:'quota exceeded'},
    {code:'session_turn_limit_exceeded',status:429},
    {code:'ABORTED'}, {code:'mystery',message:'ECONNRESET'}, {code:'PIRTEN_DELIVERY_UNCERTAIN',status:502,message:'ETIMEDOUT'},
    {code:'TRANSPORT',message:'PIRTEN_DELIVERY_UNCERTAIN'}, {code:'TIMEOUT',providerRetryAfterMs:300001},
    {code:'SERVER',providerRetryAfterMs:-1}, {code:'SERVER',providerRetryAfterMs:NaN}
  ]) {
    host.start()
    for (const retryPolicy of [{mode:'always'},{mode:'normal',retryableCodes:[failure.code]}]) {
      assert.equal(await host.request({failure,retryPolicy},()=>assert.fail('would restart through provider')),undefined)
    }
    host.end(failure)
    t.mock.timers.tick(360000)
  }
  assert.equal(await host.request({failure:{code:'PIRTEN_DELIVERY_UNCERTAIN'}},()=>assert.fail('delivery uncertain')),undefined)
  assert.deepEqual(host.appended,[]);assert.deepEqual(host.sent,[])
  const {history,pending}=await host.snapshot()
  assert.deepEqual(pending,[]);assert.equal(history[0].kind,'stopped');assert.equal(history[0].category,'uncertain')
  assert.doesNotMatch(JSON.stringify(history),/PIRTEN|ETIMEDOUT/)
})

for (const limit of [0,1,3,10]) test(`chat step cap ${limit} includes mixed transient failures without native or resume stacking`,async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const host=requestHost(t,limit===3 ? {} : {maxRetries:limit})
  const codes=['TRANSPORT','SERVER','TIMEOUT','RATE_LIMIT','EMPTY_RESPONSE','upstream_stream_read_error']
  const attempt=i=>host.request({failure:{code:codes[i%codes.length],message:'private payload'},retryPolicy:{mode:'always'}},
    ()=>assert.fail('a second recovery budget was requested'))
  host.start()
  for(let i=0;i<limit;i++) {
    const result=attempt(i)
    await advance(t)
    assert.deepEqual(await result,{kind:'retry'})
  }
  assert.equal(await attempt(limit),undefined)
  host.end({code:'TIMEOUT'})
  const state=await host.snapshot()
  assert.deepEqual(state.pending,[]);assert.equal(state.history[0].kind,'exhausted')
  assert.equal(state.history[0].retry,limit);assert.equal(state.history[0].maxRetries,limit)
  assert.doesNotMatch(JSON.stringify(state),/private payload/)
  t.mock.timers.tick(300000);assert.deepEqual(host.sent,[])
  const retries=host.appended.filter(([name])=>name==='llm/retry').map(([,data])=>data)
  assert.ok(retries.every(e=>e.provider==='api'))
  assert.equal(host.appended.length,limit*2)
  assert.equal(new Set(retries.map(e=>e.retryId)).size,limit ? 1 : 0)
  assert.deepEqual(retries.map(e=>[e.retry,e.mode,e.maxRetries,e.delayMs]),Array.from({length:limit},(_,i)=>[i+1,'normal',limit,2000]))
})

test('fresh steps reset the allowance, but a hot reload and a concurrent failure cannot restart it',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const a=requestHost(t,{maxRetries:1}), failure={code:'SERVER'}
  a.start()
  const first=a.request({failure})
  assert.equal(await a.request({failure}),undefined)
  await advance(t);assert.deepEqual(await first,{kind:'retry'})
  a.dispose()
  const b=requestHost(t,{maxRetries:1},a.log)
  assert.equal(await b.request({failure}),undefined);assert.deepEqual(b.appended,[])
  b.emit('step/start',{turn:35,step:5})
  const second=b.request({failure,step:5})
  await advance(t);assert.deepEqual(await second,{kind:'retry'})
  assert.notEqual(b.appended[0][1].retryId,a.appended[0][1].retryId)
  b.emit('assistant/message',{turn:35,step:5,interrupted:true})
  b.emit('turn/end',{turn:35,reason:{kind:'aborted'}})
  assert.equal((await b.snapshot()).history[0].kind,'cancelled')
})

test('a native retry stays with its owner and cannot trigger an automatic followup',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const f=requestHost(t),failure={code:'SERVER'}
  f.start();f.emit('llm/retry',{turn:35,step:4,policyKey:'other',retry:1})
  assert.equal(await f.request({failure}),undefined)
  f.end(failure);t.mock.timers.tick(300000)
  assert.deepEqual(f.sent,[]);assert.deepEqual(f.appended,[])
})

test('a live 1.2 retry series cannot regain its budget when 1.3 loads',async t=>{
  const f=requestHost(t,{},[{type:'llm/retry',data:{turn:35,step:4,policyKey:'local-stream-recovery/v2',retry:10}}])
  assert.equal(await f.request({failure:{code:'SERVER'}},()=>assert.fail('legacy retries must count')),undefined)
  assert.deepEqual(f.appended,[])
})

test('an eligible root turn with no scheduled request retry may resume once after Retry-After',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const f=requestHost(t), failure={code:'STREAM_CLOSED',providerRetryAfterMs:40000}
  f.start();f.end(failure)
  assert.equal((await f.snapshot()).pending[0].until,40000)
  t.mock.timers.tick(39999);assert.deepEqual(f.sent,[])
  t.mock.timers.tick(1);assert.equal(f.sent.length,1)
  assert.equal(f.sent[0].source.kind,'plugin:local-stream-recovery')
  f.emit('turn/start',{turn:35});f.emit('user/message',f.sent[0]);f.end(failure)
  t.mock.timers.tick(40000);assert.equal(f.sent.length,1)
})

test('chat honors Retry-After including the 300-second boundary and logs only after waiting',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const f=requestHost(t)
  for (const [providerRetryAfterMs,delay] of [[1,2000],[6012.5,6013],[300000,300000]]) {
    const start=Date.now(),attempt=f.request({failure:{code:'RATE_LIMIT',status:429,providerRetryAfterMs}})
    const {pending}=await f.snapshot()
    assert.equal(pending[0].until,start+delay)
    assert.equal(f.appended.at(-1)[1].delayMs,delay)
    t.mock.timers.tick(delay-1);await Promise.resolve()
    assert.equal(f.appended.at(-1)[0],'llm/retry')
    t.mock.timers.tick(1);assert.deepEqual(await attempt,{kind:'retry'})
    assert.equal(f.appended.at(-1)[0],'llm/retry-started')
    assert.deepEqual((await f.snapshot()).pending,[])
  }
})

test('chat stop or unload during backoff removes pending work without a start, retry or continuation',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  for (const stop of ['abort','unload']) {
    const host=requestHost(t),signal=new AbortController(),failure={code:'TIMEOUT'}
    host.start()
    const stopped=host.request({signal:signal.signal,failure})
    if (stop==='abort') signal.abort();else host.dispose()
    assert.equal(await stopped,undefined)
    host.end(failure);t.mock.timers.tick(300000)
    assert.deepEqual(host.sent,[])
    assert.deepEqual(host.appended.map(([name])=>name),['llm/retry'])
    assert.deepEqual((await host.snapshot()).pending,[])
  }
})

test('disabled plugin delegates requests without taking over or scheduling a followup',async t=>{
  const host=requestHost(t,{enabled:false}),failure={code:'TIMEOUT'}
  host.start()
  assert.equal(await host.request({failure},()=>42),42)
  host.end(failure);assert.deepEqual((await host.snapshot()).pending,[]);assert.deepEqual(host.appended,[])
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

test('compaction honors cancellation during backoff and never retries middleware exceptions',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const delayed={...failed,reason:{...failed.reason,failure:{...failed.reason.failure,providerRetryAfterMs:5000}}}
  const host=compactionHost(t,async function*(){yield delayed})
  const controller=new AbortController()
  host.event('compaction/start')
  const result=collect(host.ctx.llm.stream({...compact,signal:controller.signal}))
  await advance(t)
  controller.abort();await assert.rejects(result,{name:'AbortError'})
  host.event('compaction/end',{error:'[object Object]'})
  t.mock.timers.tick(10000);assert.equal(host.requests.length,1)
  const state=await host.snapshot();assert.equal(state.pending.length,0)
  assert.equal(state.history.some(r=>r.kind==='compact-failed'),false)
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
  let handler, saved={delaysSeconds:[1],maxRetries:10,spacingSeconds:3}
  const ctx={on:events.on.bind(events),effect:f=>disposers.push(f()),inject:(_,fn)=>fn(ctx),agents:{get:()=>agent},fiber:{entry:{}},
    get:()=>({edit:async(_,fn)=>{saved=fn(saved)}}),webServer:{register:r=>{handler=r.handler;return ()=>{}}}}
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
  await request({action:'update',patch:{enabled:false}},403,'guest')
  assert.equal((await request()).settings.enabled,true)
  await request({action:'update',patch:{maxRetries:11}},422)
  await request({action:'update',patch:{maxRetries:-1}},422)
  await request({action:'update',patch:{resumeSeconds:301}},422)
  await request({action:'update',patch:{fallbackModel:'provider/model'}},422)
  await request({action:'update',patch:{unknown:true}},400)
  assert.equal((await request()).settings.maxRetries,10)
  await request({action:'update',patch:{resumeSeconds:20}})
  assert.equal(saved.resumeSeconds,20)
  assert.equal(Object.hasOwn(saved,'delaysSeconds'),false)
  assert.equal(saved.maxRetries,10)
  assert.equal(Object.hasOwn(saved,'spacingSeconds'),false)
  saved.maxRetries=7
  const updated=await request({action:'update',patch:{resumeSeconds:30,autoResume:false,fallbackModel:'backup-1'}})
  assert.deepEqual(updated.settings,{enabled:true,maxRetries:7,autoResume:false,resumeSeconds:30,fallbackModel:'backup-1'})
  assert.deepEqual((await request()).settings,updated.settings,'both surfaces read the same saved settings')
  assert.equal(saved.maxRetries,7)
  await request({action:'update',patch:{maxRetries:2,autoResume:true,fallbackModel:''}})
  assert.equal(saved.maxRetries,2)
  const emit=(type,data)=>events.emit('session/event',session,{type,data})
  emit('turn/start',{turn:2});emit('user/message',{source:{kind:'user'}})
  emit('turn/end',{turn:2,reason:{kind:'error',error:{message:'gateway_concurrency_limit'}}})
  const first=await request()
  assert.equal(first.pending.length,1)
  assert.ok(first.resumeVersion)
  assert.equal((await request()).resumeVersion,first.resumeVersion)
  await request({action:'cancel'},409)
  await request({action:'cancel',resumeVersion:first.resumeVersion},403,'guest')
  emit('turn/start',{turn:3});emit('user/message',{source:{kind:'user'}})
  emit('turn/end',{turn:3,reason:{kind:'error',error:{message:'gateway_concurrency_limit'}}})
  await request({action:'cancel',resumeVersion:first.resumeVersion},409)
  const current=await request()
  assert.notEqual(current.resumeVersion,first.resumeVersion)
  assert.equal(current.pending.length,1)
  const result=await request({action:'cancel',resumeVersion:current.resumeVersion})
  assert.equal(result.pending.length,0);assert.equal(result.history[0].kind,'resume-cancelled')
  await request({action:'cancel',resumeVersion:current.resumeVersion},409)
})
