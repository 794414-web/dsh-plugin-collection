import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {validate,createQueue,classify} from './recovery.js'

for (const file of ['package.json','locale/zh.json','locale/en.json']) JSON.parse(readFileSync(new URL(file,import.meta.url),'utf8'))
assert.deepEqual(validate(),{enabled:true,maxRetries:3,autoResume:true,resumeSeconds:30,fallbackModel:''})
for (const maxRetries of [0,1,10]) {
  assert.deepEqual(validate({maxRetries,spacingSeconds:30,delaysSeconds:[60]}),{...validate(),maxRetries})
}
for (const maxRetries of [-1,0.1,11,Infinity,NaN,false,null,'1']) assert.throws(()=>validate({maxRetries}))
assert.throws(()=>validate({unknownSetting:true}))
assert.throws(()=>validate({resumeSeconds:9}))
assert.throws(()=>validate({fallbackModel:'other/model'}))

for (const [failure,category] of [
  [{status:401,code:'AUTH'},'permanent'],
  [{status:429,code:'RATE_LIMIT'},'concurrency'],
  [{status:502,code:'BAD_GATEWAY'},'temporary'],
  [{status:503,code:'UNAVAILABLE'},'temporary'],
  [{code:'SERVER'},'temporary'],
  [{code:'EMPTY_RESPONSE'},'stream'],
  [{code:'STREAM_CLOSED'},'stream'],
  [{code:'RATE_LIMIT'},'concurrency'],
  [{code:'upstream_stream_read_error'},'stream'],
  [{code:'TRANSPORT'},'transport'],
  [{code:'TIMEOUT'},'timeout'],
  [{code:'MODEL_NOT_FOUND',status:404},'model'],
  [{code:'INVALID_REQUEST',status:404,message:'Model abc not found'},'model'],
  [{code:'MODEL_NOT_FOUND',status:503},'permanent'],
  [{code:'PIRTEN_DELIVERY_UNCERTAIN',status:503,message:'upstream_error: ETIMEDOUT'},'uncertain'],
  [{code:'TRANSPORT',message:'PIRTEN_DELIVERY_UNCERTAIN'},'uncertain'],
  [{code:'RATE_LIMIT',status:429,message:'insufficient_quota'},'permanent'],
  [{code:'INVALID_REQUEST',status:503,message:'upstream_error'},'permanent'],
  [{code:'CONTEXT_WINDOW_EXCEEDED',status:429},'permanent'],
  [{code:'IMAGE_OFFLOAD_REQUIRED',status:503},'permanent'],
  [{code:'SERVER',message:'session_turn_limit_exceeded'},'permanent'],
  [{code:'ABORTED',message:'upstream_stream_read_error'},'permanent'],
  [{code:'ABORTED'},'permanent'],
  [{code:'UNKNOWN',message:'ECONNRESET'},'unknown'],
  [{code:'mystery',status:503,message:'service temporarily unavailable'},'unknown'],
  [{code:'CONTENT_REFUSED',status:503},'permanent'],
  [{code:'INVALID_CREDENTIAL',status:429},'permanent'],
  [{code:'SERVER',status:501},'permanent'],
  [{code:'mystery'},'unknown']
]) assert.equal(classify(failure),category)
for (const providerRetryAfterMs of [-1,Infinity,NaN,300001,'5000']) {
  assert.equal(classify({code:'TIMEOUT',providerRetryAfterMs}),'backoff')
}

const queue=createQueue(50), start=Date.now()+30, controller=new AbortController(), slots=[{},{},{},{}]
const results=slots.map((slot,index)=>queue(index===3?'other':'same',start,slot,index===1?controller.signal:new AbortController().signal))
assert.deepEqual(slots.map(slot=>slot.until-start),[0,50,100,0])
controller.abort()
assert.deepEqual(await Promise.all(results),[true,false,true,true])
console.log('PASS: bounded retry settings preserve the old profile limit')
console.log('PASS: permanent and uncertain delivery take priority over transient hints')
console.log('PASS: retry queue cancellation and same-provider scheduling')
