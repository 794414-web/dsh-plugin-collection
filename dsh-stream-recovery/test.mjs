import assert from 'node:assert/strict'
import {installRecovery,validate,createQueue,classify} from './recovery.js'
import {readFileSync} from 'node:fs'
for (const f of ['package.json','locale/zh.json','locale/en.json']) JSON.parse(readFileSync(f,'utf8'))
let run,dispose
const events=[]
const ctl=new AbortController()
const p={agent:{session:{append:(...args)=>events.push(args)}},signal:ctl.signal,turn:1,step:1,provider:'test',failure:{code:'upstream_stream_read_error'}}
const history=[], listeners={}
installRecovery({on:(key,fn)=>listeners[key]=fn,effect:f=>dispose=f()}, {settings:()=>validate({spacingSeconds:1}),pending:new Map(),record:e=>history.push(e)},[1,1])
run=listeners['agent/request-error']
const none=()=>undefined
const retry={kind:'retry'}
for(const failure of [{code:'upstream_error',status:401},{code:'upstream_error',message:'insufficient quota'},{code:'unknown'},{code:'upstream_error',providerRetryAfterMs:350000}]) assert.equal(await run({...p,failure},none),undefined)
assert.equal(await run({...p,retryPolicy:{mode:'always'}},none),undefined)
assert.equal(await run(p,()=>retry),retry)
assert.equal(events.length,0)
assert.deepEqual(await run(p,none),retry)
p.failure={code:'other',message:'upstream_error: Upstream request failed'}
assert.deepEqual(await run(p,none),retry)
assert.equal(await run(p,none),undefined)
assert.equal(events.length,4)
assert.equal(events[0][1].retryId,events[3][1].retryId)
listeners['session/event'](p.agent.session,{type:'turn/end',data:{turn:1,reason:{kind:'error'}}})
assert.equal(history.at(-1).kind,'failed')
p.step++
const interrupted = {code:'server_error',message:'上游响应在完成前中断，请重新发起请求。 (request id: example)'}
for (const failure of [{...interrupted,status:403},{code:'server_error',message:'配置错误'}]) {
  assert.equal(await run({...p,failure},none),undefined)
}
assert.deepEqual(await run({...p,failure:interrupted},none),retry)
assert.deepEqual(await run({...p,failure:{code:'unknown',message:`server_error: ${interrupted.message}`,status:200}},none),retry)
listeners['session/event'](p.agent.session,{type:'assistant/message',data:{turn:1}})
assert.equal(history.at(-1).kind,'recovered')
p.step++
p.failure={status:429,providerRetryAfterMs:4000}
const stopped=run(p,none);await Promise.resolve();ctl.abort();assert.equal(await stopped,undefined)
assert.ok(events.at(-1)[1].delayMs>=4000)
assert.equal(events.at(-1)[1].retry,1)
const pending=run({...p,signal:new AbortController().signal},none);await Promise.resolve();dispose();assert.equal(await pending,undefined)
assert.equal(events.length,10)
for(const [message,category] of Object.entries({gateway_concurrency_limit:'concurrency',upstream_http2_stream_error:'stream','OpenAI Responses stream ended before a terminal response event':'stream',UND_ERR_SOCKET:'transport','malformed server-sent event JSON':'stream',upstream_unavailable:'temporary','Service temporarily unavailable':'temporary','stream idle timeout':'timeout','Request aborted':'permanent','session_turn_limit_exceeded':'permanent','cyber_policy':'permanent'})) assert.equal(classify({message}),category)
assert.equal(classify({status:404,message:'Model X is not supported by any configured route'}),'model')
assert.throws(()=>validate({maxRetries:11}))
assert.throws(()=>validate({fallbackModel:'other/model'}))
const queue=createQueue(50), start=Date.now()+30, controller=new AbortController(), slots=[{},{},{},{}]
const results=slots.map((s,i)=>queue(i===3?'other':'same',start,s,i===1?controller.signal:new AbortController().signal))
assert.deepEqual(slots.map(s=>s.until-start),[0,50,100,0]);controller.abort()
assert.equal(slots[2].until,start+50)
assert.deepEqual(await Promise.all(results),[true,false,true,true])
console.log('PASS: provider spacing, cancellation, model validation, classification and history')
console.log('PASS: metadata, filters, native delegation, both upstream failures, cap, new step, retry-after, stop, unload')
