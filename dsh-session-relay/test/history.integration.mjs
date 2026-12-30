import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { assistantCount, createHistoryGuard, historyProjection, selectHistoryRanges } from '../src/history.js';
import { checkpointText } from '../src/checkpoint.js';
import * as plugin from '../index.js';
import { memoryProjection, listRecords } from '../src/memory.js';

assert.ok(process.env.DSH_INSTALL_DIR, 'Use the installed Electron runtime and DSH_INSTALL_DIR');
const installed = createRequire(pathToFileURL(resolve(process.env.DSH_INSTALL_DIR, 'package.json')));
const load = name => import(pathToFileURL(installed.resolve(name)).href);
const { Context } = await load('@deepseek-ai/cordis');
const { LlmRuntime, LlmAdapter } = await load('@deepseek-ai/dsh-llm');
const { buildSessionHeader, checkSessionLog } = await load('@deepseek-ai/dsh-session');
const { SessionDataService, ArraySessionData } = await load('@deepseek-ai/dsh-session-data');
const { SessionStore, Session } = await load('@deepseek-ai/dsh-session-store');
const { SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection');
const { TokenMeter } = await load('@deepseek-ai/dsh-token-meter');
const { BasicCompactionEngine } = await load('@deepseek-ai/dsh-compaction-basic');
const { CommandRuntime } = await load('@deepseek-ai/dsh-commands');
const PROVIDER = 'history-integration-fake';
const MODEL = 'fake-model';
const TURN_LIMIT = '400 ' + JSON.stringify({ code: 'session_turn_limit_exceeded' });
const Q_REFUSAL = 'q API error (400): {"code":"invalid_request_error","message":"本站不支持上下文压缩，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）","type":"invalid_request_error"}';
const QQQQ_REFUSAL = 'qqqq API error (400): {"code":"invalid_request_error","message":"Context compaction is not supported. Start a new session to continue. Completed turns will still count toward your pass rate.","type":"invalid_request_error"}';

// The packaged installation does not ship dsh-agent-loop-testkit. Keep the
// fixture in memory using the public data provider and log validation APIs.
class MemorySessionDataService extends SessionDataService {
  async createData(header, { seed, inheritedEventCount, signal }) {
    signal?.throwIfAborted();
    return new ArraySessionData(checkSessionLog(header.id, header, seed, inheritedEventCount, 'snapshot'), this);
  }
  async open(id) {
    this.assertLive(id);
    throw new Error('History fixtures replay explicit seeds; they do not open stored Sessions');
  }
}

function textChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
}

async function fixture(count, { summaryFailure, live = false, tools = false, instructions = {}, auto = false, terse = false,
  offlineProvider = PROVIDER, summaryConfig = {},
  summaryText = 'Checkpoint: preserve sentinel-alpha, finish the existing task, and keep the recent messages.' } = {}) {
  const ctx = new Context();
  const calls = [];
  const dataHandles = [];
  let guard;
  async function close() {
    try { await guard?.drain(); }
    finally {
      try { await ctx.fiber.dispose(); }
      finally { await Promise.all(dataHandles.map(data => data.close())); }
    }
  }
  async function createData(seed) {
    const data = await ctx.sessionData.create(buildSessionHeader(randomUUID()), { seed });
    dataHandles.push(data);
    return data;
  }
  async function replay(events) {
    const data = await createData(events);
    const replayed = Session.fromData(data, { mode: 'create', projections: ctx.sessions.messageProjections });
    await data.flush();
    return replayed;
  }
  try {
    await ctx.plugin(MemorySessionDataService);
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionProjectionRegistry);
    await ctx.plugin(LlmRuntime);
    if (live) {
      const { LocalCredentialProvider } = await load('@deepseek-ai/dsh-credentials-local');
      await ctx.plugin(LocalCredentialProvider, { watch: false });
      await ctx.plugin(await load('@deepseek-ai/dsh-llm-pi-ai'), { providers: { xingchiap: {
        api: 'openai-responses', baseURL: 'https://api.xingchiapi.com/v1', apiKeyEnv: 'XINGCHIAP_API_KEY',
        retryPolicy: { mode: 'normal', maxRetries: 0 },
        models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', contextWindow: 1000000, maxTokens: 2048 }],
      } } });
    } else {
      class FakeGateway extends LlmAdapter {
        async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 1000000 } }; }
        async *stream(options) {
          const assistants = options.messages.filter(message => message.role === 'assistant').length;
          calls.push({ purpose: options.purpose, assistants });
          const failure = options.purpose === 'compaction' ? summaryFailure : undefined;
          if (assistants >= 100 || failure) {
            const message = failure ?? TURN_LIMIT;
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message } } };
            return;
          }
          yield* textChunks(options.purpose === 'compaction'
            ? (typeof summaryText === 'function' ? summaryText(options, calls) : summaryText) : 'Continued successfully.');
        }
      }
      ctx.llm.registerAdapter([...new Set([offlineProvider, PROVIDER])], new FakeGateway());
    }
    await ctx.plugin(TokenMeter);
    await ctx.plugin(BasicCompactionEngine, { auto, maxTokens: 2048, ...summaryConfig,
      ...(auto ? { thresholdRatio: 0.01, headroomTokens: 0 } : {}) });
    const projection = await ctx.sessionProjections.register(historyProjection);
    const provider = live ? 'xingchiap' : offlineProvider;
    const model = live ? 'gpt-6.1-sol' : MODEL;
    const data = await createData();
    const session = ctx.sessions.prepare(data, { mode: 'create' });
    await data.flush();
    await ctx.effect(() => {
      const detach = ctx.sessions.enter(session);
      try { ctx.sessions.announce(session); }
      catch (error) { detach(); throw error; }
      return detach;
    });
    session.append('request/header', { reason: 'initial', header: { config: { provider, model, maxTokens: 64 } } });
    session.append('turn/start', { turn: 0 });
    session.append('step/start', { turn: 0, step: 0 });
    session.append('system/message', { turn: 0, step: 0, message: { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'You are a coding assistant. Preserve task facts during compaction.' }] } }, { surfaceOp: 'append' });
    for (let i = 0; i < count; i++) {
      for (const role of instructions[i] ?? []) {
        session.append(`${role}/message`, { turn: 0, step: 0, message: { id: randomUUID(), role,
          source: { kind: role === 'system' ? 'system-prompt' : 'agent-context' },
          content: [{ type: 'text', text: `Keep ${role} instruction ${i} verbatim at its original priority.` }] } }, { surfaceOp: 'append' });
      }
      const detail = `Task progress ${i}: sentinel-alpha is required; retain exact task state and continue after compaction. `;
      session.append('user/message', { id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: terse ? 'OK?' : detail.repeat(2) }] }, { surfaceOp: 'append' });
      const text = terse ? 'OK.' : `Completed step ${i}. ${detail.repeat(2)}`;
      const calls = tools ? [0, 1].map(index => ({ type: 'tool-call', id: `call-${i}-${index}`, name: 'inspect', arguments: '{}' })) : [];
      const content = [{ type: 'text', text }, ...calls];
      session.append('assistant/message', { turn: 0, step: 0, message: { id: randomUUID(), role: 'assistant', source: { kind: 'model', provider, model }, content },
        stream: textChunks(text).map((chunk, time) => ({ type: 'chunk', time, chunk })) }, { surfaceOp: 'append' });
      for (const call of calls) {
        session.append('tool/result', { turn: 0, step: 0, message: { id: randomUUID(), role: 'tool',
          toolCallId: call.id, name: call.name, source: { kind: 'tool', callId: call.id },
          content: [{ type: 'text', text: `Inspection ${call.id} completed; preserve task state.` }] } }, { surfaceOp: 'append' });
      }
    }
    session.append('user/message', { id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue the task. Reply only OK.' }] }, { surfaceOp: 'append' });
    // The native summarizer checks the current selection after a failed request.
    const agent = { session, options: { provider, model }, model: { current: () => agent.options } };
    guard = createHistoryGuard({ compaction: () => ctx.compaction, historyOf: value => projection.stateOf(value),
      measureOf: value => ctx.tokenMeter.measure(value.session) });
    return { ctx, session, agent, guard, projection, calls, provider, model, replay, close };
  } catch (error) {
    await close();
    throw error;
  }
}

for (const [count, remaining, summaries] of [[90, 20, 1], [101, 21, 1], [300, 60, 3]]) {
  test(`installed Session and compaction backend repair ${count} assistant messages with durable replay`, async () => {
    const fx = await fixture(count);
    try {
      const before = fx.session.snapshotEvents();
      await fx.guard.ensure(fx.agent);
      assert.equal(assistantCount(fx.projection.stateOf(fx.session)), remaining);
      const summaryCalls = fx.calls.filter(call => call.purpose === 'compaction');
      assert.equal(summaryCalls.length, summaries);
      assert.ok(summaryCalls.every(call => call.assistants <= 80));
      const after = fx.session.snapshotEvents();
      assert.equal(after.filter(event => event.type === 'assistant/message').length, count, 'raw original history is retained');
      assert.equal(after.filter(event => event.type === 'compaction/summary').length, summaries);
      assert.ok(fx.session.deriveMessages().some(message => JSON.stringify(message).includes('sentinel-alpha')));
      const replayed = await fx.replay(after);
      assert.deepEqual(replayed.deriveMessages(), fx.session.deriveMessages());
      assert.equal(assistantCount(fx.projection.stateOf(replayed)), remaining);
      assert.ok(after.length > before.length);
      const chunks = [];
      for await (const chunk of fx.ctx.llm.stream({ provider: fx.provider, model: fx.model, sessionId: fx.session.id, messages: fx.session.deriveMessages() })) chunks.push(chunk);
      assert.equal(chunks.at(-1).reason.kind, 'stop');
    } finally { await fx.close(); }
  });
}

test('installed compaction preserves instruction roles, tool pairs, recent records and replay', async () => {
  const fx = await fixture(101, { tools: true, instructions: { 0: ['developer', 'system'], 35: ['developer'], 65: ['system'] } });
  try {
    const protectedMessages = fx.session.deriveMessages().filter(message => ['system', 'developer'].includes(message.role));
    const recent = fx.session.deriveMessages().slice(-81);
    await fx.guard.ensure(fx.agent);
    assert.ok(assistantCount(fx.projection.stateOf(fx.session)) < 90);
    assert.deepEqual(fx.session.deriveMessages().filter(message => ['system', 'developer'].includes(message.role)), protectedMessages);
    assert.deepEqual(fx.session.deriveMessages().slice(-81), recent);
    assert.ok(fx.calls.filter(call => call.purpose === 'compaction').every(call => call.assistants <= 80));
    const replayed = await fx.replay(fx.session.snapshotEvents());
    assert.deepEqual(replayed.deriveMessages(), fx.session.deriveMessages());
    assert.equal(replayed.snapshotEvents().filter(event => event.type === 'tool/result').length, 202);
  } finally { await fx.close(); }
});

async function installRelay(fx, config = {}) {
  const records = new Map();
  fx.ctx.provide('storageDomain', { async open() { return {
    table() { return { get: key => records.get(key), async put(key, value) { records.set(key, value); } }; },
    async close() {},
  }; } });
  await fx.ctx.plugin(CommandRuntime);
  return await fx.ctx.plugin(plugin, config);
}

async function memoryFixture(fx, config = {}, { goalTools = true } = {}) {
  const { SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt');
  const { ToolsService } = await load('@deepseek-ai/dsh-tools');
  const { GoalService } = await load('@deepseek-ai/dsh-goal');
  const { ctx, session } = fx;
  const agent = { ...fx.agent, ctx, id: session.id, status: 'running', model: { current: () => fx.agent.options } };
  ctx.provide('agents', { get: id => id === agent.id ? agent : undefined, currentInitiator: () => agent });
  await ctx.plugin(GoalService, {});
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(ToolsService, {});
  await ctx.plugin(await load('@deepseek-ai/dsh-tool-registry-native'), {});
  if (goalTools) await ctx.plugin(await load('@deepseek-ai/dsh-tool-goal'), {});
  const projection = await ctx.sessionProjections.register(memoryProjection);
  const fiber = await installRelay(fx, config);
  const signal = new AbortController().signal;
  const command = async line => (await ctx.commands.execute(agent, `/relay ${line}`, [], signal)).result;
  async function execute(input, name = 'relay_memory', expectFailure = false) {
    const call = { type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(input) };
    session.append('assistant/message', { turn: 0, step: 0, message: { id: randomUUID(), role: 'assistant',
      source: { kind: 'model', ...fx.agent.options }, content: [call] }, stream: [] }, { surfaceOp: 'append' });
    await ctx.tools.execute({ agent, calls: [call], signal, log: { turn: 0, step: 0 } });
    const [event] = await session.readEvents(session.seq - 1, session.seq);
    assert.equal(event.type, 'tool/result');
    assert.equal(!!event.data.message.isError, expectFailure, event.data.message.content[0]?.text);
    return event.data.message.content[0]?.text;
  }
  return { agent, execute, command, projection, fiber, signal };
}

test('installed tools and runtime-context recall originals across actual compression, replay and unload', async () => {
  const fx = await fixture(101, { offlineProvider: 'qq', tools: true });
  try {
    const { ctx, session } = fx;
    const { agent, execute, command, projection, fiber } = await memoryFixture(fx);
    const input = { agent, scope: agent, session };
    const assembly = await ctx.systemPrompt.assemble(input);
    assert.equal(assembly.tools.filter(t => t.name === 'relay_memory').length, 1);
    const reminder = () => ctx.systemPrompt.refreshContext(assembly, input).contexts.find(c => c.name === 'session-relay-review')?.text;
    assert.ok(!reminder());
    const source = projection.stateOf(session).entries[17].seq;
    await fx.guard.ensure(agent);
    assert.match(reminder(), /relay_memory/);
    assert.doesNotMatch(reminder(), /sentinel-alpha/);
    assert.ok(!session.surface.nodes.includes(source));
    const anchor = await command('anchor');
    assert.equal(anchor.kind, 'success');
    assert.match(anchor.text, /Task progress 0:/);
    assert.match(anchor.text, /\/relay read/);
    assert.match(await execute({ action: 'anchor' }), /Task progress 0:/);
    assert.match((await command('memory 3')).text, /Task progress 17:/);
    assert.match((await command(`read ${source}`)).text, /Task progress 17:/);
    assert.equal((await command('read 3')).kind, 'error');
    assert.match(await execute({ action: 'read', seq: source }), /Task progress 17:/);
    const replay = await fx.replay(await session.readEvents());
    assert.deepEqual(projection.stateOf(replay), projection.stateOf(session));
    assert.match(await listRecords(replay, projection.stateOf(replay), false, 3), /Task progress 17:/);
    assert.equal(fx.calls.length, 0);
    await fiber.dispose();
    assert.equal(ctx.tools.get('relay_memory', agent), undefined);
    assert.ok(!(await ctx.systemPrompt.assemble(input)).contexts.some(c => c.name === 'session-relay-review'));
  } finally { await fx.close(); }
});

test('installed command and tool pipeline enforce opt-in reviews only, including later corrections', async () => {
  const fx = await fixture(0, { offlineProvider: 'qq' });
  try {
    const { ctx, session } = fx;
    const { agent, command, execute, projection, signal } = await memoryFixture(fx);
    assert.equal((await command('run 核对导出 --review')).kind, 'error');
    assert.ok(!ctx.goals.get(agent));
    const constraint = session.append('user/message', { role: 'user', source: { kind: 'user' }, id: randomUUID(),
      content: [{type:'text',text:'必须兼容旧版客户端'}] }, { surfaceOp: 'append' }).seq;
    const result = await command('run --review --long 核对导出');
    assert.equal(result.kind, 'success', result.text);
    const state = () => projection.stateOf(session);
    const guard = action => ctx.tools.checkGuards({ agent, name: 'update_goal', arguments: { action,
      goal_id: ctx.goals.get(agent).id, revision: ctx.goals.get(agent).revision }, signal });
    assert.equal(ctx.goals.get(agent).objective, '核对导出');
    assert.equal(result.sourceEventSeq, state().goal);
    assert.equal(state().strict, true);
    assert.ok(guard('complete'));
    assert.equal(guard('pause'), undefined);
    assert.match(await execute({ action: 'audit', page: 1, offset: 0, seq: 0, version: 0, checks: [] }), /核对导出/);
    assert.match(await execute({ action: 'review', page: 1, seq: 0, offset: 0, version: state().epoch,
      checks: [{ seq: state().goal, evidence: '导出样本和基线已核对' }] }), /relay-review/);
    assert.match(guard('complete').reason, /仍缺 2/);
    assert.match((await command('audit')).text, /必须兼容旧版客户端/);
    await execute({ action: 'review', version: state().epoch, checks: [
      { seq: constraint, evidence: 'v1 客户端读取导出样本成功' },
      { seq: state().entries[0].seq, evidence: '先前答复格式已由后续任务替代' },
    ] });
    const receipt = session.seq - 1;
    assert.equal(guard('complete'), undefined);
    assert.match((await command('audit')).text, /已交依据 3\/3/);
    assert.match((await command(`read #${receipt}`)).text, /v1 客户端读取导出样本成功/);
    const replay = await fx.replay(await session.readEvents());
    assert.deepEqual(projection.stateOf(replay), state());
    assert.match(await listRecords(replay, projection.stateOf(replay), true), /v1 客户端读取导出样本成功/);
    session.append('user/message', { role: 'user', source: { kind: 'user' }, id: randomUUID(),
      content: [{type:'text',text:'禁止修改数据库'}] }, { surfaceOp: 'append' });
    assert.ok(guard('complete'));
    assert.equal((await command(`read ${receipt}`)).kind, 'error');
    assert.match((await command('audit')).text, /禁止修改数据库/);
    assert.equal((await command('pause')).kind, 'success');
    assert.equal((await command('resume')).kind, 'success');
    ctx.goals.clear(agent, ctx.goals.get(agent));
    assert.equal((await command('run 普通任务')).kind, 'success');
    assert.equal(guard('complete'), undefined);
    assert.doesNotMatch((await command('audit')).text, /禁止修改数据库/);
    assert.equal(fx.calls.length, 0);
  } finally { await fx.close(); }
});

test('real goal tool cannot complete early; a reload preserves review ownership and evidence', async () => {
  const fx = await fixture(0, { offlineProvider:'qq' });
  try {
    const {ctx,session} = fx;
    const {agent,execute,projection,command,fiber} = await memoryFixture(fx);
    assert.equal((await command('run --review 校验导出')).kind,'success');
    const goal = ctx.goals.get(agent);
    const complete = { action:'complete', goal_id:goal.id, revision:goal.revision };
    assert.match(await execute(complete,'update_goal',true), /仍缺/);
    assert.equal(ctx.goals.get(agent).phase,'active');
    const state = projection.stateOf(session);
    await execute({action:'review',version:state.epoch,checks:state.entries.map(({seq})=>({seq,evidence:'对比样本已通过'}))});
    await fiber.dispose();
    await ctx.plugin(plugin,{});
    assert.equal(ctx.commands.list(agent).filter(c=>c.name==='relay').length,1);
    assert.equal(ctx.tools.getAll(agent).filter(c=>c.name==='relay_memory').length,1);
    await execute(complete,'update_goal');
    assert.equal(ctx.goals.get(agent).phase,'complete');
    assert.match((await command('audit')).text, /对比样本已通过/);
    assert.equal(fx.calls.length,0);
  } finally {await fx.close();}
});

test('a preset without update_goal can recall history but must not start a review-only goal', async () => {
  const fx = await fixture(0, { offlineProvider:'qq' });
  try {
    const {agent,command,execute}=await memoryFixture(fx,{}, {goalTools:false});
    assert.match(await execute({action:'memory'}),/Continue the task/);
    assert.equal((await command('run --review 核对')).kind,'error');
    assert.ok(!fx.ctx.goals.get(agent));
  } finally {await fx.close();}
});

test('paused strict goal cannot be silently downgraded by disabling task memory on reload', async () => {
  const fx=await fixture(0,{offlineProvider:'qq'});
  try {
    const {agent,command,fiber}=await memoryFixture(fx);
    assert.equal((await command('run --review 核对')).kind,'success');
    assert.equal((await command('pause')).kind,'success');
    await fiber.dispose();
    const disabled=await fx.ctx.plugin(plugin,{taskMemory:false});
    assert.equal((await command('resume')).kind,'error');
    assert.equal(fx.ctx.goals.get(agent).phase,'paused');
    await disabled.dispose();
    await fx.ctx.plugin(plugin,{});
    assert.equal((await command('resume')).kind,'success');
    assert.match((await command('audit')).text,/须逐项自查/);
  } finally {await fx.close();}
});

test('disabled task memory adds neither tool nor prompt, rejects opt-in runs and leaves ordinary goals alone', async () => {
  const fx = await fixture(0, { offlineProvider: 'qq' });
  try {
    const {ctx, session} = fx;
    const {agent,command} = await memoryFixture(fx, {taskMemory:false});
    const assembly = await ctx.systemPrompt.assemble({agent,scope:agent,session});
    assert.ok(!assembly.tools.some(t=>t.name==='relay_memory'));
    assert.ok(!assembly.contexts.some(c=>c.name==='session-relay-review'));
    for (const line of ['anchor','memory','read 0','audit','run --review 验证表格']) assert.equal((await command(line)).kind,'error');
    assert.ok(!ctx.goals.get(agent));
    assert.equal((await command('run 普通任务')).kind,'success');
    assert.equal((await command('pause')).kind,'success');
    assert.equal(fx.calls.length,0);
  } finally {await fx.close();}
});

test('installed plugin runs its bounded guard before native automatic pressure compaction', async () => {
  // This test requires an unquoted checkpoint. Default 0.4 quotes are exercised below.
  const fx = await fixture(101, { auto: true, summaryConfig: { retainTail: true, retainTokens: 2000 } });
  try {
    await installRelay(fx);
    const decision = { kind: 'enter', messages: [], startsRequestSeries: true };
    const actual = await fx.ctx.waterfall('agent/pre-step', {
      agent: fx.agent, modelSelection: { provider: PROVIDER, model: MODEL }, signal: new AbortController().signal,
    }, async () => decision);
    assert.equal(actual, decision);
    assert.equal(assistantCount(fx.projection.stateOf(fx.session)), 21);
    assert.equal(fx.calls.filter(call => call.purpose === 'compaction').length, 1);
    assert.equal(fx.calls[0].assistants, 80, 'native pressure did not dispatch its unbounded summary first');
    const commandAgent = { ...fx.agent, ctx: fx.ctx, model: { current: () => ({ provider: PROVIDER, model: MODEL }) } };
    assert.ok(fx.ctx.commands.list(commandAgent).find(command => command.name === 'relay')?.input?.hint,
      'Web command directory must expose an argument claim for /relay status');
    const beforeStatus = fx.session.deriveMessages();
    const status = await fx.ctx.commands.execute(commandAgent, '/relay status', [], new AbortController().signal);
    assert.equal(status.result.kind, 'success');
    assert.match(status.result.text, /21/);
    assert.match(status.result.text, /跳过服务端轮换/);
    assert.deepEqual(fx.session.deriveMessages(), beforeStatus, 'status commands do not enter model history');
    const commandEvents = fx.session.snapshotEvents().filter(event => event.type.startsWith('command/'));
    assert.equal(commandEvents[0].type, 'command/run');
    assert.equal(commandEvents[0].data.name, 'relay');
    assert.equal(commandEvents[0].data.args, ' status');
    assert.equal(commandEvents[1].type, 'command/done');
    assert.equal(commandEvents[1].data.kind, 'success');
  } finally { await fx.close(); }
});

for (const [offlineProvider, count, remaining] of [['q', 90, 20], ['qq', 101, 21], ['qq', 300, 60], ['qqqq', 90, 20]]) {
test(`${offlineProvider} at ${count} replies: local handoff, replay, no summary call and successful continuation`, async () => {
  const fx = await fixture(count, { offlineProvider, summaryFailure: offlineProvider === 'qqqq' ? QQQQ_REFUSAL : Q_REFUSAL, tools: true });
  try {
    await installRelay(fx);
    const before = fx.session.deriveMessages();
    const decision = { kind: 'enter', messages: [], startsRequestSeries: true };
    const actual = await fx.ctx.waterfall('agent/pre-step', {
      agent: fx.agent, turn: 0, step: 1, modelSelection: fx.agent.options, signal: new AbortController().signal,
    }, async () => decision);
    assert.equal(actual, decision);
    const visible = fx.session.deriveMessages();
    assert.deepEqual(visible.slice(-81), before.slice(-81));
    assert.equal(visible.filter(m => m.role === 'assistant').length, remaining);
    assert.ok(fx.session.surface.replaceGeneration > 0);
    const events = fx.session.snapshotEvents();
    assert.deepEqual(events.filter(event => event.type.startsWith('compaction/')).map(event => event.type), []);
    assert.equal(events.filter(e => e.type === 'assistant/message').length, count);
    assert.equal(events.filter(e => e.type === 'tool/result').length, count * 2);
    const checkpoint = visible.find(m => m.source.kind === 'compact-checkpoint');
    assert.match(checkpoint.content[0].text, /Task progress 0:/, 'the first real UserMessage survives repeated handoffs');
    assert.equal(checkpoint.content[0].text.match(/本地会话交接/g).length, 1);
    assert.ok(events.find(e => e.data.id === checkpoint.id).sourceEventSeqs.length > 0);
    assert.deepEqual((await fx.replay(events)).deriveMessages(), visible);
    const chunks = [];
    for await (const chunk of fx.ctx.llm.stream({ ...fx.agent.options, sessionId: fx.session.id,
      messages: fx.session.deriveMessages() })) chunks.push(chunk);
    assert.equal(chunks.at(-1).reason.kind, 'stop');
    assert.equal(fx.calls.length, 1);
    assert.notEqual(fx.calls[0].purpose, 'compaction');
    assert.equal(fx.calls[0].assistants, remaining);
  } finally { await fx.close(); }
});
}

test('q checkpoint follows the last answered route after replay, not a changed request header', async () => {
  const fx = await fixture(90, { offlineProvider: 'q', summaryFailure: Q_REFUSAL });
  try {
    fx.session.append('request/header', { reason: 'initial', header: { config: { provider: PROVIDER, model: MODEL } } });
    const session = await fx.replay(fx.session.snapshotEvents());
    const before = session.snapshotEvents().length;
    assert.equal(await fx.guard.ensure({ ...fx.agent, session }), 1);
    assert.equal(session.snapshotEvents().length, before + 1);
    assert.equal(fx.calls.length, 0);
  } finally { await fx.close(); }
});

test('respect explicit summary targets in both directions, including per-model overrides', async () => {
  const fx = await fixture(90, { offlineProvider: 'q', summaryConfig: {
    modelPolicies: [{ provider: 'q', model: MODEL, summarizationProvider: PROVIDER, summarizationModel: MODEL }],
  } });
  try {
    assert.equal(await fx.guard.ensure(fx.agent), 1);
    assert.equal(fx.projection.stateOf(fx.session).assistants, 20);
    assert.equal(fx.calls.length, 1, 'a configured alternative still owns summaries');
  } finally { await fx.close(); }
  const other = await fixture(90, { summaryConfig: { summarizationProvider: 'q', summarizationModel: MODEL } });
  try {
    assert.equal(await other.guard.ensure(other.agent), 1);
    assert.equal(other.session.snapshotEvents().some(e => e.type.startsWith('compaction/')), false);
    assert.equal(other.projection.stateOf(other.session).assistants, 20);
  } finally { await other.close(); }
});

for (const [offlineProvider, quoteBeforeSummary] of [['qq', false], ['qq', true], ['qqqq', false]]) {
test(`${offlineProvider} native pressure stays local and preserves requirements with quotes ${quoteBeforeSummary ? 'before' : 'after'} the summary`, async () => {
  const fx = await fixture(85, { offlineProvider, summaryFailure: offlineProvider === 'qqqq' ? QQQQ_REFUSAL : Q_REFUSAL, auto: true, tools: true,
    summaryConfig: { quoteBeforeSummary } });
  try {
    await installRelay(fx);
    const before = fx.session.deriveMessages();
    const decision = { kind: 'enter', messages: [] };
    assert.equal(await fx.ctx.waterfall('agent/pre-step', {
      agent: fx.agent, turn: 0, step: 1, modelSelection: fx.agent.options, signal: new AbortController().signal,
    }, async () => decision), decision);
    assert.deepEqual(fx.session.deriveMessages().at(-1), before.at(-1));
    assert.equal(fx.calls.length, 0, 'even the independent native hook must not contact the provider');
    const events = fx.session.snapshotEvents();
    assert.ok(events.some(e => e.type === 'compaction/summary'), 'native transaction actually ran');
    assert.ok(fx.session.surface.replaceGeneration > 0);
    const replayed = (await fx.replay(events)).deriveMessages();
    assert.deepEqual(replayed, fx.session.deriveMessages());
    const checkpoint = replayed.find(m => m.source.kind === 'compact-checkpoint');
    assert.match(checkpoint.content.at(quoteBeforeSummary ? 0 : -1).text, /<recent-messages>/);
    const merged = JSON.parse(checkpointText([checkpoint]).split('\n')[1]);
    assert.match(merged.user[0], /Task progress 0:/);
    assert.deepEqual(merged.summaryHints, []);
    assert.doesNotMatch(JSON.stringify(merged), /Inspection call-|recent-messages/);
    const chunks = [];
    for await (const chunk of fx.ctx.llm.stream({ ...fx.agent.options, sessionId: fx.session.id,
      messages: fx.session.deriveMessages() })) chunks.push(chunk);
    assert.equal(chunks.at(-1).reason.kind, 'stop');
    assert.equal(fx.calls.length, 1);
    assert.notEqual(fx.calls[0].purpose, 'compaction');
  } finally { await fx.close(); }
});
}

test('failed installed summary closes the compaction bracket without replacing original history', async () => {
  const fx = await fixture(101, { summaryFailure: TURN_LIMIT });
  try {
    const before = fx.session.deriveMessages();
    await assert.rejects(fx.guard.ensure(fx.agent));
    assert.deepEqual(fx.session.deriveMessages(), before);
    assert.equal(fx.session.surface.replaceGeneration, 0);
    const events = fx.session.snapshotEvents();
    assert.equal(events.filter(event => event.type === 'compaction/start').length, 1);
    assert.equal(events.filter(event => event.type === 'compaction/end').length, 1);
  } finally { await fx.close(); }
});

test('installed shrink gate rejects a tiny first fragment while the guard chooses a larger safe region', async () => {
  const fx = await fixture(90, { tools: true, instructions: { 1: ['developer'], 13: ['system'] },
    summaryText: 'Preserve sentinel-alpha and the pending task. '.repeat(80) });
  try {
    const state = fx.projection.stateOf(fx.session);
    const measurement = fx.ctx.tokenMeter.measure(fx.session);
    const ranges = selectHistoryRanges(state, {}, measurement);
    const tiny = ranges.find(range => range.assistants === 1);
    assert.ok(tiny.tokens < ranges[0].tokens);
    const original = fx.session.deriveMessages();
    const protectedMessages = original.filter(message => ['system', 'developer'].includes(message.role));
    const recent = original.slice(-81);
    await assert.rejects(fx.ctx.compaction.compactRegion(tiny.start, tiny.end, fx.agent), /summary is not smaller than the shadowed content/);
    assert.deepEqual(fx.session.deriveMessages(), original, 'the failed native transaction preserves the surface');
    await fx.guard.ensure(fx.agent);
    assert.ok(fx.projection.stateOf(fx.session).assistants < 90);
    assert.equal(fx.calls.length, 2);
    assert.equal(fx.calls[0].assistants, 1);
    assert.ok(fx.calls[1].assistants > 1 && fx.calls[1].assistants <= 80);
    assert.deepEqual(fx.session.deriveMessages().filter(message => ['system', 'developer'].includes(message.role)), protectedMessages);
    assert.deepEqual(fx.session.deriveMessages().slice(-81), recent);
    const events = fx.session.snapshotEvents();
    assert.equal(events.filter(event => event.type === 'compaction/start').length, 2);
    assert.equal(events.filter(event => event.type === 'compaction/end').length, 2);
    assert.equal(events.filter(event => event.type === 'compaction/summary').length, 1);
    assert.equal(events.filter(event => event.type === 'assistant/message').length, 90);
    assert.deepEqual((await fx.replay(events)).deriveMessages(), fx.session.deriveMessages());
    const continuation = [];
    for await (const chunk of fx.ctx.llm.stream({ provider: fx.provider, model: fx.model, sessionId: fx.session.id,
      messages: fx.session.deriveMessages() })) continuation.push(chunk);
    assert.equal(continuation.at(-1).reason.kind, 'stop');
  } finally { await fx.close(); }
});

test('installed shrink rejection recovers using another native transaction without removing failed input', async () => {
  const fx = await fixture(90, { terse: true, instructions: { 35: ['developer'] },
    summaryText: (_options, calls) => calls.length === 1 ? 'Retain every explicit task constraint. '.repeat(160) : 'Continue the existing task.' });
  try {
    const state = fx.projection.stateOf(fx.session);
    const first = selectHistoryRanges(state, {}, fx.ctx.tokenMeter.measure(fx.session))[0];
    await fx.guard.ensure(fx.agent);
    assert.equal(fx.calls.length, 2);
    assert.equal(fx.projection.stateOf(fx.session).assistants, 55);
    for (const seq of first.seqs) assert.ok(fx.session.surface.nodes.includes(seq));
    const events = fx.session.snapshotEvents();
    assert.equal(events.filter(event => event.type === 'compaction/start').length, 2);
    assert.equal(events.filter(event => event.type === 'compaction/end').length, 2);
    assert.equal(events.filter(event => event.type === 'compaction/summary').length, 1);
    assert.deepEqual((await fx.replay(events)).deriveMessages(), fx.session.deriveMessages());
  } finally { await fx.close(); }
});

test('all native size rejections stop safely and unchanged failed ranges are not requested again', async () => {
  const fx = await fixture(90, { terse: true, instructions: { 30: ['developer'], 60: ['system'] },
    summaryText: 'Retain every explicit task constraint. '.repeat(160) });
  try {
    const before = fx.session.deriveMessages();
    await assert.rejects(fx.guard.ensure(fx.agent), /Every available safe history region/);
    assert.equal(fx.calls.length, 3);
    await assert.rejects(fx.guard.ensure(fx.agent), /Every available safe history region/);
    assert.equal(fx.calls.length, 3, 'failed transaction markers do not clear the rejection cache');
    assert.deepEqual(fx.session.deriveMessages(), before);
    const events = fx.session.snapshotEvents();
    assert.equal(events.filter(event => event.type === 'compaction/start').length, 3);
    assert.equal(events.filter(event => event.type === 'compaction/end').length, 3);
    assert.equal(events.filter(event => event.type === 'compaction/summary').length, 0);
    assert.equal(fx.session.surface.replaceGeneration, 0);
    assert.deepEqual((await fx.replay(events)).deriveMessages(), before);
  } finally { await fx.close(); }
});

test('installed summary input changes invalidate a cached rejection without changing the selected old span', async () => {
  const fx = await fixture(90, { terse: true, summaryText: 'Retain every explicit task constraint. '.repeat(160) });
  try {
    const source = selectHistoryRanges(fx.projection.stateOf(fx.session), {}, fx.ctx.tokenMeter.measure(fx.session))[0];
    await assert.rejects(fx.guard.ensure(fx.agent), /Every available safe history region/);
    await assert.rejects(fx.guard.ensure(fx.agent), /Every available safe history region/);
    assert.equal(fx.calls.length, 1);
    const header = fx.session.requestHeader();
    fx.session.append('request/header', { reason: 'initial', header: { ...header,
      tools: [{ name: 'inspect', description: 'Inspect task state', parameters: { type: 'object', properties: {} } }] } });
    await assert.rejects(fx.guard.ensure(fx.agent), /Every available safe history region/);
    assert.equal(fx.calls.length, 2);
    const head = fx.session.surface.nodes[0];
    fx.session.append('system/message', { turn: 0, step: 0, message: { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' },
      content: [{ type: 'text', text: 'Preserve task facts and use a terse checkpoint.' }] } },
    { surfaceOp: { op: 'replace', startSeq: head, endSeq: head }, sourceEventSeqs: [head] });
    const after = selectHistoryRanges(fx.projection.stateOf(fx.session), {}, fx.ctx.tokenMeter.measure(fx.session))[0];
    assert.deepEqual(after.seqs, source.seqs);
    assert.deepEqual(after.prices, source.prices);
    await assert.rejects(fx.guard.ensure(fx.agent), /Every available safe history region/);
    assert.equal(fx.calls.length, 3);
    assert.equal(fx.projection.stateOf(fx.session).assistants, 90);
    assert.deepEqual((await fx.replay(fx.session.snapshotEvents())).deriveMessages(), fx.session.deriveMessages());
  } finally { await fx.close(); }
});

test('the original qq failure authorizes one rederived request after measured progress, never a generic 400', async () => {
  const fx = await fixture(35, { offlineProvider: 'qq', tools: true });
  try {
    await installRelay(fx);
    const controller = new AbortController();
    const message = Q_REFUSAL.replace(/^q /, 'qq ');
    const dispatch = (failure, step = 2, provider = 'qq') => fx.ctx.waterfall('agent/request-finish', {
      agent: fx.agent, config: { provider, model: MODEL }, turn: 0, step,
      reason: { kind: 'error', failure }, signal: controller.signal,
    }, async () => undefined);
    const original = { code: 'INVALID_REQUEST', status: 400, message };
    assert.equal(await dispatch(original, 2, PROVIDER), undefined, 'the failed call owns the route, not the agent default');
    for (const other of [{ ...original, message: 'invalid input' }, { ...original, status: 429 },
      { ...original, message: Q_REFUSAL }, { ...original, code: 'RATE_LIMIT' }]) {
      assert.equal(await dispatch(other), undefined);
    }
    assert.equal(fx.session.surface.replaceGeneration, 0);
    const originalTokens = fx.ctx.tokenMeter.measure(fx.session).totalTokens;
    assert.deepEqual(await dispatch(original), { kind: 'retry' });
    assert.ok(fx.ctx.tokenMeter.measure(fx.session).totalTokens < originalTokens);
    assert.equal(await dispatch(original), undefined);
    controller.abort();
    assert.equal(await dispatch(original, 3), undefined);
    assert.equal(fx.session.surface.replaceGeneration, 1);
    assert.equal(fx.calls.length, 0);
  } finally { await fx.close(); }
});

test('installed GoalService and command registry persist, pause and explicitly resume a relay goal', async () => {
  const fx = await fixture(0, { offlineProvider: 'qq' });
  try {
    const { GoalService } = await load('@deepseek-ai/dsh-goal');
    const agent = { ...fx.agent, id: fx.session.id, ctx: fx.ctx, model: { current: () => fx.agent.options } };
    fx.ctx.provide('agents', { get: id => id === agent.id ? agent : undefined });
    await fx.ctx.plugin(GoalService, { defaultMaxGoalRounds: 9 });
    await installRelay(fx);
    const command = async input => (await fx.ctx.commands.execute(agent, `/relay ${input}`, [], new AbortController().signal)).result;
    const current = () => fx.ctx.goals.get(agent);
    assert.equal((await command('run --long 核对工作区并运行测试')).kind, 'success');
    assert.equal(current().maxGoalRounds, Number.MAX_SAFE_INTEGER);
    assert.equal(current().activation, 'armed');
    assert.equal((await command('run 不应覆盖')).kind, 'error');
    assert.equal((await command('pause')).kind, 'success');
    assert.equal(current().phase, 'paused');
    assert.equal(current().activation, 'disarmed');
    assert.equal((await command('resume')).kind, 'success');
    fx.ctx.goals.disarm(agent);
    const status = await command('status');
    assert.match(status.text, /目标待恢复/);
    assert.match(status.text, /不会自动启动/);
    assert.match(status.text, /qq.*本地交接/);
    assert.equal(current().activation, 'disarmed', 'read-only status must not restart a stopped goal');
    assert.equal((await command('resume')).kind, 'success');
    const goal = current();
    const roundPrompt = round => ({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: `round ${round}` }],
      source: { kind: 'goal', goalId: goal.id, revision: goal.revision, round } });
    for (let round = 1; round <= 3; round++) {
      fx.session.append('user/message', roundPrompt(round), { surfaceOp: 'append' });
      fx.session.append('user/message', { id: randomUUID(), role: 'user', source: { kind: 'runtime-context' },
        content: [{ type: 'text', text: 'Current session facts' }] }, { surfaceOp: 'append' });
      fx.session.append('assistant/message', { turn: 0, step: 0, message: { id: randomUUID(), role: 'assistant',
        source: { kind: 'model', ...fx.agent.options }, content: [{ type: 'text', text: 'no change' }] },
        stream: textChunks('no change').map((chunk, time) => ({ type: 'chunk', time, chunk })) }, { surfaceOp: 'append' });
    }
    const result = await fx.ctx.waterfall('agent/pre-step', {
      agent, messages: [roundPrompt(4)], modelSelection: fx.agent.options, signal: new AbortController().signal,
    }, async () => assert.fail('identical non-tool rounds should stop before another dispatch'));
    assert.equal(result.kind, 'reject');
    assert.equal(current().blockedReason.code, 'relay-no-progress');
    assert.equal(current().activation, 'disarmed');
    assert.equal((await command('resume')).kind, 'success');
    const { id, revision } = current();
    fx.ctx.goals.complete(agent, { id, revision });
    assert.equal((await command('resume')).kind, 'error');
    assert.equal((await command('run 普通任务')).kind, 'success');
    assert.equal(current().maxGoalRounds, 9, 'ordinary mode honors the configured deployment cap');
    assert.equal(fx.calls.length, 0, 'no live driver or model calls in this isolated service test');
  } finally { await fx.close(); }
});

if (process.env.RELAY_LIVE_VALIDATE === '1') {
  test('opt-in real gateway accepts summary repair and continuation of a synthetic 101-assistant session', { timeout: 120000 }, async () => {
    const fx = await fixture(101, { live: true });
    try {
      const signal = AbortSignal.timeout(90000);
      await fx.guard.ensure(fx.agent, signal);
      const remaining = assistantCount(fx.projection.stateOf(fx.session));
      assert.equal(remaining, 21);
      const chunks = [];
      for await (const chunk of fx.ctx.llm.stream({ provider: fx.provider, model: fx.model, sessionId: fx.session.id, messages: fx.session.deriveMessages(), maxTokens: 64, signal })) chunks.push(chunk);
      assert.equal(chunks.at(-1).reason.kind, 'stop', JSON.stringify(chunks.at(-1).reason));
      console.log(JSON.stringify({ realGatewayRecovery: true, before: 101, after: remaining, summaryRecords: fx.session.snapshotEvents().filter(event => event.type === 'compaction/summary').length }));
    } finally { await fx.close(); }
  });
}
