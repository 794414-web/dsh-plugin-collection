import test from 'node:test'
import assert from 'node:assert/strict'
import {Readable} from 'node:stream'
import {EventEmitter} from 'node:events'
import {apply} from './index.js'

test('host settings, pending continuation, owner cancellation and cleanup',async t=>{
  const events=new EventEmitter(), disposers=[]
  const route={provider:'test',model:'demo'}
  const session={id:'demo',header:{},requestContext:()=>route}
  const agent={session,model:{current:()=>route},inbox:{hasPending:false},status:'idle'}
  let handler, saved={delaysSeconds:[1]}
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
  await request({action:'update',patch:{maxRetries:11}},422)
  await request({action:'update',patch:{resumeSeconds:20}})
  assert.equal(saved.resumeSeconds,20);assert.deepEqual(saved.delaysSeconds,[1])
  const emit=(type,data)=>events.emit('session/event',session,{type,data})
  emit('turn/start',{turn:2});emit('user/message',{source:{kind:'user'}})
  emit('turn/end',{turn:2,reason:{kind:'error',error:{message:'gateway_concurrency_limit'}}})
  assert.equal((await request()).pending.length,1)
  const result=await request({action:'cancel'})
  assert.equal(result.pending.length,0);assert.equal(result.history[0].kind,'resume-cancelled')
})
