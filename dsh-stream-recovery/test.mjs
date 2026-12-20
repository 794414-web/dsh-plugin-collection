import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {validate,createQueue,classify} from './recovery.js'

for (const file of ['package.json','locale/zh.json','locale/en.json']) JSON.parse(readFileSync(file,'utf8'))
assert.deepEqual(validate(),{enabled:true,autoResume:true,resumeSeconds:30,fallbackModel:''})
assert.deepEqual(validate({maxRetries:1,spacingSeconds:30,delaysSeconds:[60]}),validate(),
  'legacy retry limits are ignored and cannot change the fixed retry policy')
assert.throws(()=>validate({unknownSetting:true}))
assert.throws(()=>validate({resumeSeconds:9}))
assert.throws(()=>validate({fallbackModel:'other/model'}))

for (const [failure,category] of [
  [{status:401,code:'AUTH'},'permanent'],
  [{status:429,code:'RATE_LIMIT'},'concurrency'],
  [{status:502,code:'BAD_GATEWAY'},'temporary'],
  [{status:503,code:'UNAVAILABLE'},'temporary'],
  [{code:'upstream_stream_read_error'},'stream'],
  [{code:'ABORTED'},'permanent'],
  [{code:'mystery'},'unknown']
]) assert.equal(classify(failure),category)

const queue=createQueue(50), start=Date.now()+30, controller=new AbortController(), slots=[{},{},{},{}]
const results=slots.map((slot,index)=>queue(index===3?'other':'same',start,slot,index===1?controller.signal:new AbortController().signal))
assert.deepEqual(slots.map(slot=>slot.until-start),[0,50,100,0])
controller.abort()
assert.deepEqual(await Promise.all(results),[true,false,true,true])
console.log('PASS: fixed two-second policy ignores legacy retry limits')
console.log('PASS: API/auth/rate-limit/server/stream/unknown errors are classified without gating retries')
console.log('PASS: retry queue cancellation and same-provider scheduling')
