import assert from 'node:assert/strict'
import {test} from 'node:test'
import {installResume} from './resume.js'

function setup(t) {
  t.mock.timers.enable({apis:['setTimeout']})
  const events = {}, pending = new Map(), sent = [], history = []
  const settings = {autoResume:true, resumeSeconds:1, fallbackModel:'backup'}
  let route = {provider:'original', model:'primary', reasoningEffort:'high'}
  const session = {id:'root',header:{},requestContext:() => route}
  const agent = {id:session.id,session,status:'idle',inbox:{hasPending:false},
    model:{current:()=>route, select:r=>{route=r}},followup:m=>sent.push(m)}
  const ctx = {on:(k,f)=>{events[k]=f},effect:f=>{events.dispose=f()},agents:{get:id=>id===session.id?agent:undefined},
    llm:{isModelInCatalog:async (p,m)=>p==='original' && m==='backup'}}
  const cancel = installResume(ctx,{classify:e=>e.code,settings:()=>settings,record:v=>history.push(v),pending})
  const emit = (type,data)=>events['session/event'](session,{type,data})
  const start = (kind='user')=>{emit('turn/start',{turn:5});emit('step/start',{step:2});emit('user/message',{source:{kind}})}
  const end = (code='stream',kind='error')=>emit('turn/end',{turn:5,reason:{kind,error:{code}}})
  return {ctx,session,agent,settings,emit,events,start,end,pending,sent,history,cancel,tick:()=>t.mock.timers.tick(1000)}
}

test('one continuation with progress, no repeat on automatic turn',t=>{
  const f=setup(t)
  f.start();f.emit('tool/call',{callId:'a'});f.emit('tool/result',{message:{toolCallId:'a'}});f.end()
  assert.equal(f.pending.size,1);assert.equal(f.sent.length,0);f.tick()
  assert.equal(f.pending.size,0);assert.equal(f.sent.length,1)
  assert.match(f.sent[0].content[0].text,/第 5 轮.*第 2 步.*1 条工具结果/)
  f.start(f.sent[0].source.kind);f.end();f.tick();assert.equal(f.sent.length,1)
})
test('a failed compaction never queues an extra turn; later ordinary steps still qualify',t=>{
  const f=setup(t)
  f.start();f.emit('compaction/end',{turn:5,error:'timeout'});f.end();f.tick()
  assert.equal(f.pending.size,0);assert.equal(f.sent.length,0)
  f.start();f.emit('compaction/end',{turn:5,error:'timeout'});f.emit('step/start',{step:3});f.end();f.tick()
  assert.equal(f.sent.length,1)
})
test('only the step with a scheduled retry is excluded; preserve intentional resume for later errors',t=>{
  const f=setup(t)
  f.start();f.emit('llm/retry',{turn:5,step:2});f.end();f.tick()
  assert.equal(f.sent.length,0)
  f.start();f.emit('llm/retry',{turn:5,step:2});f.end('model')
  assert.equal(f.pending.size,0)
  f.start();f.emit('llm/retry',{turn:5,step:2});f.emit('step/start',{step:3});f.end();f.tick()
  assert.equal(f.sent.length,1)
})
test('stop or archive before terminal failure also suppresses later scheduling',t=>{
  const f=setup(t)
  for(const event of ['workspace/session-stop','workspace/session-archived','agent/disposed']){
    f.start();f.events[event](event==='workspace/session-stop'?{sessionIds:['other','root']}:{sessionId:'root',agent:f.agent});f.end();f.tick()
    assert.equal(f.pending.size,0);assert.equal(f.sent.length,0)
  }
})
test('multi-session stops never cancel an unrelated root continuation',t=>{
  const f=setup(t)
  f.start();f.end()
  f.events['workspace/session-stop']({sessionIds:['other','elsewhere']})
  assert.equal(f.pending.size,1)
  f.events['workspace/session-stop']({sessionIds:['other','root']})
  assert.equal(f.pending.size,0);f.tick();assert.equal(f.sent.length,0)
})
test('excludes cancellation, unsafe tools, roots without user and children',t=>{
  const f=setup(t)
  for(const k of ['aborted','blocked','completed','interrupted']){f.start();f.end('stream',k);assert.equal(f.pending.size,0)}
  for(const c of ['unknown','permanent']){f.start();f.end(c);assert.equal(f.pending.size,0)}
  f.start('schedule');f.end();assert.equal(f.pending.size,0)
  f.start();f.emit('tool/call',{callId:'a'});f.end();assert.equal(f.pending.size,0)
  f.start();f.emit('tool/call',{callId:'a'});f.emit('tool/result',{message:{toolCallId:'a',isError:true}});f.end();assert.equal(f.pending.size,0)
  f.start();f.emit('tool/call',{callId:'a'});f.emit('tool/result',{message:{toolCallId:'a'},error:{code:'TOOL_ERROR'}});f.end();assert.equal(f.pending.size,0)
  f.session.header.parentSession='parent';f.start();f.end();assert.equal(f.pending.size,0)
})
for (const [name,stop] of Object.entries({
  input:f=>f.emit('agent/inbox/spliced',{}),archive:f=>f.events['workspace/session-archived']({sessionId:'root'}),
  busy:f=>{f.agent.status='running'},manual:f=>f.cancel(),disabled:f=>{f.settings.autoResume=false},
  unload:f=>f.events.dispose(),pending:f=>{f.agent.inbox.hasPending=true},changed:f=>f.agent.model.select({provider:'other',model:'primary'})
})) test(`skip stale resume: ${name}`,t=>{
  const f=setup(t);f.start();f.end();stop(f);f.tick();assert.equal(f.pending.size,0);assert.equal(f.sent.length,0)
})
test('select advertised same-provider fallback only',async t=>{
  const f=setup(t);f.settings.fallbackModel='other/backup';f.start();f.end('model');f.tick();await Promise.resolve()
  assert.equal(f.sent.length,0);assert.equal(f.pending.size,0)
  f.settings.fallbackModel='backup';f.start();f.end('model');f.tick();await Promise.resolve()
  assert.deepEqual(f.agent.model.current(),{provider:'original',model:'backup'});assert.equal(f.sent.length,1)
})
test('cancel during model lookup',async t=>{
  const f=setup(t);f.start();f.end('model');f.tick();f.cancel('root');await Promise.resolve()
  assert.equal(f.sent.length,0);assert.equal(f.agent.model.current().model,'primary');assert.equal(f.pending.size,0)
})
test('no replay after failed delivery, restore prior model',async t=>{
  const f=setup(t);f.agent.followup=()=>{throw Error('offline')};f.start();f.end('model');f.tick();await Promise.resolve()
  assert.equal(f.history.at(-1).kind,'resume-failed');assert.equal(f.agent.model.current().model,'primary');assert.equal(f.pending.size,0)
})
