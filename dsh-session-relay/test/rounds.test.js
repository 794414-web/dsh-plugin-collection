import assert from 'node:assert/strict';
import test from 'node:test';
import { roundProjection, createRoundGuard, ROUND_SOURCE } from '../src/rounds.js';
import { checkpointText } from '../src/checkpoint.js';
import { memoryProjection } from '../src/memory.js';
import { stopRepeatedRound } from '../src/goals.js';

function fixture({min = 15, source, header = {}, turn = 7, own = true, reminder} = {}) {
  const goal = {id:'g', revision:3, roundsStarted:2, maxGoalRounds:2, phase:'active', activation:'armed'};
  const goals = {get: () => goal, disarm() { goal.activation='disarmed'; }};
  const events = [], sent = [], queue = [];
  let state = roundProjection.init(), step = 0;
  const controller = new AbortController(), shutdown = new AbortController();
  const session = {id:'s',header,isOwnSeq:()=>own,eventAt:i=>events[i],get seq(){return events.length;}};
  const agent = {id:'s',session,status:'running',inbox:{nextStep:queue,nextTurn:[],get hasPending(){return !!(queue.length || this.nextTurn.length);},
    remove(id){const i=queue.findIndex(m=>m.id===id); if(i>=0)queue.splice(i,1);}},steer(m){queue.push(m);sent.push(m);}};
  const ctx = { get: name => ({goals,agents:{get:()=>agent}})[name] };
  const guard = () => createRoundGuard(ctx, () => state, min, shutdown.signal, reminder);
  let current = guard();
  const emit = (type, data, surfaceOp) => {
    const e = {seq:events.length,type,data,surfaceOp};events.push(e);state=roundProjection.apply(state,e);
  };
  const user = source => emit('user/message',{source,role:'user',content:[]},'append');
  emit('turn/start',{turn});
  function end(text = `progress ${step+1}`, {finish='stop',tools=false,interrupted=false,failed=false}={}) {
    const {messages}=current.admit({agent,turn,step:step+1,signal:controller.signal},{kind:'enter',messages:queue.splice(0)});
    step++;
    const pos = {turn,step};emit('step/start',pos);
    if(step===1)user(source ?? {kind:'goal',goalId:'g',revision:3,round:2});
    for(const m of messages)emit('user/message',m,'append');
    const content=[{type:'text',text}];
    if(tools)content.push({type:'tool-call',id:'one',name:'inspect',arguments:'{}'});
    emit('assistant/message',{...pos,interrupted,message:{role:'assistant',content},stream:[{type:'chunk',chunk:{type:'finish',reason:{kind:finish}}}]},'append');
    if(tools)emit('tool/result',{...pos,message:{isError:failed}},'append');
    emit('step/end',pos);
  }
  return {goal,agent,session,events,sent,queue,emit,user,end,shutdown,controller,get state(){return state;},
    insert:kind=>current.inserted({agent,message:{source:{kind}}}),status:()=>current.status(agent),
    reload(){current=guard();}, stop:()=>current.stopping({agent,turn,signal:controller.signal}),
    admit:(decision)=>current.admit({agent,turn,step:step+1,signal:controller.signal},decision)};
}

test('15 real model steps in one goal round; tries, tools, compaction and reload cannot reset or inflate the count', () => {
  const f=fixture();
  for(let i=1;i<=16;i++) {
    if(i===5)f.reload();
    f.emit('llm/retry',{turn:7,step:i,retry:1});
    f.emit('assistant/attempt',{turn:7,step:i});
    f.end(undefined,{tools:i<4,finish:i<4?'tool-calls':'stop'});
    if(i===6)f.emit('user/message',{source:{kind:'compact-checkpoint'}},{op:'replace'});
    if(i>=4)f.stop();
    assert.equal(f.queue.length,Number(i>=4 && i<15));
    assert.equal(f.goal.roundsStarted,2);
    assert.deepEqual(roundProjection.stateSchema.parse(f.state),f.state);
  }
  assert.equal(f.sent.length,11);
  assert.equal(new Set(f.sent.map(m=>m.id)).size,11);
  assert.equal(f.sent[0].source.kind,ROUND_SOURCE);
  assert.match(f.sent.at(-1).content[0].text,/14\/15/);
  assert.doesNotMatch(JSON.stringify(f.state),/progress/);
  assert.deepEqual(JSON.parse(checkpointText(f.sent).split('\n')[1]).user,[]);
  assert.equal(f.sent.reduce((s,data,seq)=>memoryProjection.apply(s,{seq,type:'user/message',data,surfaceOp:'append'}),memoryProjection.init()).entries.length,0);
});

test('only the exact admitted automatic goal may be extended; no other message authorizes a step', () => {
  for(const kind of ['user','plugin:local-stream-recovery','runtime-context','agent-message','schedule',ROUND_SOURCE]) {
    const f=fixture({source:{kind}});f.end();f.stop();assert.equal(f.sent.length,0,kind);
  }
  for(const source of [{round:0},{round:3},{goalId:'other'},{revision:4}]) {
    const f=fixture({source:{kind:'goal',goalId:'g',revision:3,round:2,...source}});f.end();f.stop();assert.equal(f.sent.length,0);
  }
  for(const options of [{own:false},{header:{origin:'subagent'}},{min:0}]) {
    const f=fixture(options);f.end();f.stop();assert.equal(f.sent.length,0);
  }
});

test('completion, takeover, cancellation, reconfiguration and unsafe finishes always win', () => {
  const changes=[f=>f.controller.abort(),f=>f.shutdown.abort(),f=>f.goal.phase='complete',f=>f.goal.phase='paused',
    f=>f.goal.phase='blocked',f=>f.goal.activation='disarmed',f=>f.goal.revision++,f=>f.agent.status='idle',
    f=>f.agent.inbox.nextTurn.push({}),f=>f.queue.push({}),f=>f.user({kind:'user'}),f=>f.emit('turn/end',{turn:7}),
    f=>f.emit('goal/change',{operation:'edit'}),f=>f.emit('model/selection',{}),f=>f.emit('subagent/catalog',{})];
  for(const change of changes){const f=fixture();f.end();change(f);f.stop();assert.equal(f.sent.length,0,String(change));}
  for(const opts of [{finish:'max-tokens'},{interrupted:true},{tools:true},{finish:'error'},{finish:'aborted'}]){
    const f=fixture();f.end('answer',opts);f.stop();assert.equal(f.sent.length,0);
  }
  const f=fixture();f.end('tools',{tools:true,failed:true});f.end();f.stop();assert.equal(f.sent.length,0);
});

test('a queued reminder cannot authorize a fresh turn or follow a changed goal; preserve real input and series metadata', () => {
  const f=fixture();f.end();f.stop();f.stop();assert.equal(f.sent.length,1);
  const messages=f.queue.splice(0);
  const decision=Object.freeze({kind:'enter',messages,startsRequestSeries:true});
  assert.equal(f.admit(decision),decision);
  const g=fixture();g.end();g.stop();const stale=g.queue.splice(0);g.goal.revision++;
  const human={id:'human',role:'user',source:{kind:'user'}};
  assert.deepEqual(g.admit({...decision,messages:[...stale,human]}),{...decision,messages:[human]});
  const h=fixture();h.end();h.stop();h.controller.abort();assert.equal(h.queue.length,0);
  const i=fixture();i.end();i.stop();i.shutdown.abort();assert.equal(i.queue.length,0);
});

test('human takeover, edits, shutdown and cancellation while recalling the task cannot queue stale work', async () => {
  for (const race of [f => f.insert('user'), f => f.goal.revision++, f => f.shutdown.abort(),
    f => f.controller.abort(), f => f.agent.inbox.nextTurn.push({}), f => f.emit('turn/end', {turn:7})]) {
    const read = Promise.withResolvers();
    const f = fixture({ reminder: () => read.promise });
    f.end();
    const stop = f.stop();
    race(f);
    read.resolve('stale quote');
    await stop;
    assert.equal(f.sent.length, 0, String(race));
  }
});

test('stop rather than spend the floor on identical replies or a request for human confirmation', () => {
  const f=fixture();for(let i=0;i<3;i++){f.end('same unchanged response');f.stop();}
  assert.equal(f.sent.length,2);assert.equal(f.goal.activation,'disarmed');
  const g=fixture();g.end('请确认是否允许发布？');g.stop();assert.equal(g.sent.length,0);assert.equal(g.goal.activation,'disarmed');
});

test('a request for confirmation still stops automatic rounds at the step threshold', () => {
  const f=fixture({min:2});
  f.end(); f.stop();
  f.end('结果已整理。请确认是否发布？'); f.stop();
  assert.equal(f.sent.length,1);
  assert.equal(f.goal.activation,'disarmed');
});

test('a repeated reply separated by a relay steer still counts as one stalled long-mode round', () => {
  const goal = {id:'g', revision:3, roundsStarted:3, maxGoalRounds:Number.MAX_SAFE_INTEGER, phase:'active', activation:'armed'};
  const prompt = round => ({source:{kind:'goal', goalId:'g', revision:3, round}});
  for (const change of ['none','user','tool','revision','different']) {
    const events=[];
    const append = (type, data, calls=0) => events.push({type,data,calls,seq:events.length});
    const answer = (text,calls) => append('assistant/message',{message:{content:[{type:'text',text}]}},calls);
    for (let round=1;round<=3;round++) {
      const message = prompt(round);
      if (round===2 && change==='revision') message.source.revision--;
      append('user/message', message);
      answer(round===2 && change==='different' ? 'new evidence' : 'unchanged',Number(round===2 && change==='tool'));
      append('user/message',{source:{kind:round===2 && change==='user' ? 'user' : ROUND_SOURCE}});
      append('user/message',{source:{kind:'runtime-context'}});
      answer('unchanged');
    }
    let blocked;
    const goals = {get:()=>goal,block:(_agent,_ref,reason)=>{blocked=reason.code;}};
    const agent = {session:{eventAt:seq=>events[seq]}};
    assert.equal(stopRepeatedRound(goals,agent,[prompt(4)],()=>({nodes:events})),change==='none',change);
    assert.equal(blocked,change==='none' ? 'relay-no-progress' : undefined);
  }
});

test('hot reload or takeover invalidates the outstanding reminder without erasing another message', () => {
  const f=fixture(); f.end(); f.stop();
  const messages=f.queue.splice(0);
  f.reload();
  const context={source:{kind:'runtime-context'}};
  const human={source:{kind:'user'}};
  const decision={kind:'enter',messages:[...messages,context]};
  assert.deepEqual(f.admit(decision).messages,[]);
  assert.deepEqual(f.admit({...decision,messages:[...decision.messages,human]}).messages,[context,human]);
});

test('handoff after a failed tool or subagent launch still yields to the human, never to a recovery producer', () => {
  for (const mode of ['failed','child','message']) {
    const f=fixture();
    f.end('work',{tools:true,failed:mode==='failed'});
    if (mode==='child') f.emit('subagent/catalog',{});
    if (mode==='message') f.emit('tool/call',{name:'send_message'});
    f.end(); f.stop();
    assert.equal(f.sent.length,0,mode);
    f.insert('plugin:local-stream-recovery');
    assert.equal(f.goal.activation,'armed');
    f.insert('user');
    assert.equal(f.goal.activation,'disarmed',mode);
    assert.match(f.status(),/人工输入/);
    f.goal.revision++;
    assert.doesNotMatch(f.status(),/人工输入/);
  }
});
