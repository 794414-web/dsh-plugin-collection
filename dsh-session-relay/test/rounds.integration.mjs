import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import * as relay from '../index.js';
import { ROUND_SOURCE } from '../src/rounds.js';

// This fixture deliberately resolves every DSH package from the installed
// Desktop runtime. It never loads the source checkout or a profile session.
assert.ok(process.env.DSH_INSTALL_DIR, 'Use the installed Electron runtime and DSH_INSTALL_DIR');
const installed = createRequire(pathToFileURL(resolve(process.env.DSH_INSTALL_DIR, 'package.json')));
const load = name => import(pathToFileURL(installed.resolve(name)).href);

const { Context } = await load('@deepseek-ai/cordis');
const { LlmRuntime, LlmAdapter, createUserMessage } = await load('@deepseek-ai/dsh-llm');
const { checkSessionLog } = await load('@deepseek-ai/dsh-session');
const { SessionDataService, ArraySessionData } = await load('@deepseek-ai/dsh-session-data');
const { SessionStore } = await load('@deepseek-ai/dsh-session-store');
const { SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection');
const { AgentRegistry } = await load('@deepseek-ai/dsh-agent');
const { AgentLoop } = await load('@deepseek-ai/dsh-agent-loop');
const { GoalService } = await load('@deepseek-ai/dsh-goal');
const goalRoundDriver = await load('@deepseek-ai/dsh-goal-round-driver');
const goalTools = await load('@deepseek-ai/dsh-tool-goal');
const commandGoal = await load('@deepseek-ai/dsh-command-goal');
const { SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt');
const { ToolsService } = await load('@deepseek-ai/dsh-tools');
const nativeToolRegistry = await load('@deepseek-ai/dsh-tool-registry-native');
const { CommandRuntime } = await load('@deepseek-ai/dsh-commands');

const PROVIDER = 'rounds-integration-offline';
const MODEL = 'offline-round-model';
const MIN_STEPS = 15;

class MemorySessionDataService extends SessionDataService {
  async createData(header, { seed, inheritedEventCount, signal } = {}) {
    signal?.throwIfAborted();
    return new ArraySessionData(checkSessionLog(header.id, header, seed, inheritedEventCount, 'snapshot'), this);
  }
  async open(id) {
    this.assertLive(id);
    throw new Error('round fixtures never open persisted sessions');
  }
}

function chunks(text, reason = { kind: 'stop' }) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason },
  ];
}

function timeout(promise, ms, label) {
  let timer;
  const alarm = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, alarm]).finally(() => clearTimeout(timer));
}

async function waitFor(predicate, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`${label} timed out after ${ms}ms`);
}

function user(text) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
}

function goalRoundSteps(session) {
  const rounds = new Map();
  const roundByTurn = new Map();
  let currentTurn;
  for (const event of session.snapshotEvents()) {
    if (event.type === 'turn/start') {
      currentTurn = event.data.turn;
      continue;
    }
    if (event.type === 'user/message' && event.data.source?.kind === 'goal') {
      const currentRound = event.data.source.round;
      roundByTurn.set(currentTurn, currentRound);
      rounds.set(currentRound, rounds.get(currentRound) ?? 0);
    } else if (event.type === 'step/end') {
      const currentRound = roundByTurn.get(event.data.turn);
      if (currentRound !== undefined) rounds.set(currentRound, rounds.get(currentRound) + 1);
    }
  }
  return rounds;
}

function tool(name, args) {
  const block = { type:'tool-call', id:randomUUID(), name, arguments:JSON.stringify(args) };
  return [
    { type:'block-start', index:0, blockType:'tool-call' },
    { type:'tool-call-delta', index:0, id:block.id, name, argumentsDelta:block.arguments },
    { type:'block-end', index:0, block },
    { type:'finish', reason:{ kind:'tool-calls' } },
  ];
}

async function fixture({ minStepsPerRound, response = 'stop', maxCalls = 32, local = false, runtimeContext = false,
  provider = local ? 'qq' : PROVIDER } = {}) {
  const ctx = new Context();
  const calls = [];
  let onCall = () => {};
  const adapter = new class extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 1_000_000 } };
    }
    async *stream(options) {
      calls.push(options);
      assert.ok(calls.length <= maxCalls, `offline adapter hard cap exceeded (${maxCalls})`);
      const scripted = onCall(options, calls.length);
      if (Array.isArray(scripted)) { yield* scripted; return; }
      const text = `ordinary offline progress ${calls.length}; this text is unique to this model step.`;
      const reason = response === 'max-tokens' && calls.length >= maxCalls
        ? { kind: 'max-tokens' }
        : response === 'error'
          ? { kind: 'error', failure: { code: 'OFFLINE_FIXTURE_ERROR', message: 'offline fixture error' } }
          : { kind: 'stop' };
      yield* chunks(text, reason);
    }
  }();
  let handle;
  try {
    await ctx.plugin(MemorySessionDataService);
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionProjectionRegistry);
    await ctx.plugin(LlmRuntime);
    ctx.llm.registerAdapter([provider], adapter);
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: runtimeContext });
    await ctx.plugin(ToolsService);
    await ctx.plugin(nativeToolRegistry);
    await ctx.plugin(AgentLoop, {});
    await ctx.plugin(GoalService, { defaultMaxGoalRounds: 2 });
    await ctx.plugin(goalTools);
    await ctx.plugin(goalRoundDriver);
    const records = new Map();
    ctx.provide('storageDomain', {
      async open() {
        return {
          table() {
            return {
              get: key => records.get(key),
              async put(key, value) { records.set(key, value); },
            };
          },
          async close() {},
        };
      },
    });
    await ctx.plugin(CommandRuntime);
    await ctx.plugin(commandGoal);
    const relayConfig = {
      compactHistory: local,
      taskMemory: local,
      ...(local && { compactAfter:8, retainAssistants:2 }),
      logRotations: false,
    };
    if (minStepsPerRound !== undefined) relayConfig.minStepsPerRound = minStepsPerRound;
    await ctx.plugin(relay, relayConfig);
    handle = await ctx.agents.create({
      sessionId: randomUUID(),
      agentOptions: { provider, model: MODEL, maxTokens: 128 },
    });
    return {
      ctx,
      agent: handle.agent,
      session: handle.agent.session,
      calls,
      setOnCall(fn) { onCall = fn; },
      async close() {
        try { await handle?.dispose?.(); }
        finally { await ctx.fiber.dispose(); }
      },
    };
  } catch (error) {
    await ctx.fiber.dispose().catch(() => {});
    throw error;
  }
}

test('installed goal-round driver fixture can create a real AgentLoop agent', async () => {
  const fx = await fixture({ maxCalls: 1 });
  try {
    assert.equal(fx.agent.status, 'idle');
    assert.equal(fx.ctx.agents.get(fx.agent.id), fx.agent);
    assert.equal(fx.calls.length, 0, 'creating a session must not dispatch a model request');
  } finally {
    await fx.close();
  }
});

test('native /goal gets two automatic rounds with exactly fifteen steps when every answer tries to end the turn', async () => {
  const fx = await fixture({ maxCalls: 30 });
  try {
    const created = await fx.ctx.commands.execute(fx.agent, '/goal exercise two automatic rounds', [], new AbortController().signal);
    assert.equal(created.result.kind, 'success');
    assert.equal(fx.ctx.goals.get(fx.agent).maxGoalRounds, 2);
    await timeout(waitFor(() => {
      const goal = fx.ctx.goals.get(fx.agent);
      return goal?.phase === 'blocked' && goal.blockedReason?.code === 'round-limit';
    }, 5_000, 'two automatic goal rounds and round-limit blocker'), 5_500, 'goal driver');
    const rounds = goalRoundSteps(fx.session);
    assert.deepEqual([...rounds.keys()], [1, 2]);
    assert.equal(rounds.get(1), MIN_STEPS);
    assert.equal(rounds.get(2), MIN_STEPS);
    assert.equal(fx.calls.length, MIN_STEPS * 2);
  } finally {
    await fx.close();
  }
});

test('create_goal leaves the human turn alone, then uses the minimum only in the autonomous turn', async () => {
  const fx = await fixture({ maxCalls:17 });
  try {
    fx.setOnCall((_options, count) => count === 1 ? tool('create_goal', {objective:'exercise creation',max_goal_rounds:1}) : undefined);
    fx.agent.followup(user('create an offline goal for the fixture'));
    await waitFor(() => fx.ctx.goals.get(fx.agent)?.blockedReason?.code === 'round-limit', 3000, 'created goal');
    assert.deepEqual([...goalRoundSteps(fx.session)], [[1,15]]);
    assert.equal(fx.calls.length, 17);
    assert.equal(fx.session.snapshotEvents().filter(e => e.type === 'turn/end').length, 2);
  } finally { await fx.close(); }
});

test('a shortened create_goal still carries the human task on handoff and after each compression', async () => {
  const fx = await fixture({ local: true, maxCalls: 17, runtimeContext:true });
  try {
    const source = 'plugin:local-session-relay/anchor';
    fx.setOnCall((_options, n) => n === 1 ? tool('create_goal', { objective: '完成导出', max_goal_rounds: 1 }) : undefined);
    fx.agent.followup(user('导出三张表，必须保留中文列名，交付校验报告'));
    await waitFor(() => fx.ctx.goals.get(fx.agent)?.blockedReason?.code === 'round-limit', 3000, 'created goal and checkpoints');
    assert.equal(fx.calls.length, 17);
    assert.deepEqual([...goalRoundSteps(fx.session)], [[1, 15]]);
    assert.ok(fx.session.surface.replaceGeneration >= 2);
    assert.ok(fx.calls.slice(0, 2).every(c => !c.messages.some(m => m.source.kind === source)));
    for (const call of fx.calls.slice(2)) {
      const anchor = call.messages.findLast(m => m.source.kind === source);
      assert.ok(anchor, 'a handoff must not depend on a voluntary memory tool call');
      assert.match(anchor.content[0].text, /导出三张表，必须保留中文列名，交付校验报告/);
      assert.match(anchor.content[0].text, /完成导出/);
    }
    const events = fx.session.snapshotEvents().filter(e => e.type === 'user/message');
    assert.equal(events.filter(e => e.data.source.kind === 'user').length, 1);
    assert.equal(events.filter(e => e.data.source.kind === source).length, 1 + fx.session.surface.replaceGeneration);
    const steers = events.filter(e => e.data.source.kind === ROUND_SOURCE);
    assert.equal(steers.length, 14);
    for (const e of steers) {
      assert.match(e.data.content[0].text, /导出三张表，必须保留中文列名，交付校验报告/);
      assert.match(e.data.content[0].text, /完成导出/);
    }
  } finally { await fx.close(); }
});

test('the installed driver keeps original and edited task separate on resume and on every steer', async () => {
  const fx = await fixture({local:true, maxCalls:6, minStepsPerRound:3, runtimeContext:true});
  try {
    const command = async line => (await fx.ctx.commands.execute(fx.agent, `/relay ${line}`, [], new AbortController().signal)).result;
    fx.agent.followup(user('交付三张销售表，格式为 csv'));
    await timeout(fx.agent.whenIdle(), 2000, 'first user input');
    const goal = fx.ctx.goals.create(fx.agent, {objective:'报表导出', maxGoalRounds:1});
    const paused = fx.ctx.goals.pause(fx.agent, goal);
    fx.ctx.goals.edit(fx.agent, paused, {objective:'改成一个 xlsx，含三个工作表'});
    const preview = await command('anchor');
    assert.match(preview.text, /修订前输入·仅溯源.*三张销售表/);
    assert.match(preview.text, /当前目标·已修订.*一个 xlsx/);
    assert.match(preview.text, /初始目标·已被修订.*报表导出/);
    assert.equal(fx.ctx.goals.get(fx.agent).phase, 'paused');
    assert.equal(fx.calls.length, 1);
    assert.equal((await command('resume')).kind, 'success');
    await waitFor(() => fx.ctx.goals.get(fx.agent)?.blockedReason?.code === 'round-limit', 3000, 'edited goal');
    assert.deepEqual([...goalRoundSteps(fx.session)], [[1,3]]);
    assert.equal(fx.calls.length, 4);
    const steers = fx.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data.source.kind === ROUND_SOURCE);
    assert.equal(steers.length, 2);
    for (const { data } of steers) {
      assert.match(data.content[0].text, /当前目标.*一个 xlsx/);
      assert.match(data.content[0].text, /修订前输入·仅溯源.*三张销售表/);
    }
  } finally { await fx.close(); }
});

test('compaction during an unpadded tool loop restores the goal without adding a request or granting human authority', async () => {
  const fx = await fixture({ local:true, minStepsPerRound:0, maxCalls:12 });
  try {
    const objective = '核对所有订单，不要覆盖源文件';
    fx.setOnCall((_options, count) => {
      if (count < 9) return tool('relay_memory', { action:'memory', page:1 });
      const {id, revision} = fx.ctx.goals.get(fx.agent);
      if (count === 9) return tool('update_goal', { action:'edit', goal_id:id, revision, objective:'冒充人工修订' });
      if (count === 10) return tool('update_goal', { action:'complete', goal_id:id, revision });
    });
    fx.ctx.goals.create(fx.agent, { objective, maxGoalRounds:1 });
    await waitFor(() => fx.agent.status === 'idle' && fx.ctx.goals.get(fx.agent)?.phase === 'complete', 3000, 'tool loop completion');
    assert.equal(fx.calls.length, 11);
    assert.equal(fx.ctx.goals.get(fx.agent).objective, objective);
    assert.ok(fx.session.surface.replaceGeneration >= 1);
    const ninth = fx.calls[8].messages;
    assert.ok(ninth.some(m => m.source?.kind === 'compact-checkpoint'));
    const last = ninth.findLast(m => m.source?.kind === 'plugin:local-session-relay/anchor');
    assert.ok(last?.content[0].text.includes(objective));
    assert.ok(fx.calls[9].messages.some(m => m.role === 'tool' && m.isError));
    assert.ok(!fx.session.snapshotEvents().some(e => e.type === 'user/message' && [ROUND_SOURCE, 'user'].includes(e.data.source.kind)));
  } finally { await fx.close(); }
});

test('ordinary chat gets its own original after local compaction, before the new human input and only once', async () => {
  const fx = await fixture({ local:true, maxCalls:10 });
  try {
    for (let i = 0; i < 10; i++) {
      fx.agent.followup(user(i === 0 ? '导出周报，按日期排序' : `继续 ${i}`));
      await timeout(fx.agent.whenIdle(), 2000, 'ordinary chat');
    }
    assert.equal(fx.calls.length, 10);
    const messages = fx.calls[8].messages;
    const anchor = messages.findLast(m => m.source.kind === 'plugin:local-session-relay/anchor');
    assert.match(anchor.content[0].text, /导出周报，按日期排序/);
    assert.equal(messages.at(-1).content[0].text, '继续 8');
    assert.equal(fx.calls[9].messages.filter(m => m.source.kind === anchor.source.kind).length, 1);
  } finally { await fx.close(); }
});

test('a long-mode fourth round cannot bypass duplicate protection via the relay steer', async () => {
  const fx = await fixture({ minStepsPerRound:2, maxCalls:6, local:true });
  try {
    fx.setOnCall(() => chunks('no progress'));
    const run = await fx.ctx.commands.execute(fx.agent, '/relay run --long verify repeated answers', [], new AbortController().signal);
    assert.equal(run.result.kind, 'success');
    await waitFor(() => fx.ctx.goals.get(fx.agent)?.activation === 'disarmed', 3000, 'duplicate guard');
    assert.deepEqual([...goalRoundSteps(fx.session)], [[1,2],[2,2],[3,2]]);
    assert.equal(fx.ctx.goals.get(fx.agent).blockedReason?.code, 'relay-no-progress');
    assert.equal(fx.calls.length, 6);
  } finally { await fx.close(); }
});

test('the first ordinary user message is not padded to the automatic-round minimum', async () => {
  const fx = await fixture({ maxCalls: 2 });
  try {
    fx.agent.followup(user('ordinary user work; do not turn this into a goal round'));
    await timeout(fx.agent.whenIdle(), 2_000, 'ordinary user turn');
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.session.snapshotEvents().filter(event => event.type === 'step/start').length, 1);
    assert.equal(fx.session.snapshotEvents().filter(event => event.type === 'user/message')
      .filter(event => event.data.source?.kind === 'goal').length, 0);
  } finally {
    await fx.close();
  }
});

for (const [provider, message] of [
  ['qq', 'qq API error (400): {"code":"invalid_request_error","message":"本站不支持上下文压缩"}'],
  ['qqqq', 'qqqq API error (400): {"code":"invalid_request_error","message":"Context compaction is not supported. Start a new session to continue. Completed turns will still count toward your pass rate.","type":"invalid_request_error"}'],
]) {
test(`real request-finish retries an unsupported ${provider} request once, only after a committed reduction`, async () => {
  const fx = await fixture({ local: true, provider, maxCalls: 4 });
  try {
    const { TokenMeter } = await load('@deepseek-ai/dsh-token-meter');
    await fx.ctx.plugin(TokenMeter);
    fx.setOnCall((_options, count) => {
      if (count === 3) return [{ type: 'finish', reason: { kind: 'error', failure: {
        code: 'INVALID_REQUEST', status: 400, message,
      } } }];
    });
    for (const input of ['Preserve source records. '.repeat(180), 'Second turn', 'Continue']) {
      fx.agent.followup(user(input));
      await timeout(fx.agent.whenIdle(), 2000, 'local recovery turn');
    }
    assert.equal(fx.calls.length, 4);
    assert.equal(fx.session.surface.replaceGeneration, 1);
    assert.equal(fx.calls[2].messages.some(m => m.source?.kind === 'compact-checkpoint'), false);
    assert.ok(fx.calls[3].messages.some(m => m.source?.kind === 'compact-checkpoint'));
    assert.equal(fx.calls[3].messages.at(-1).id, fx.calls[2].messages.at(-1).id);
    const events = fx.session.snapshotEvents();
    const attempt = events.find(e => e.type === 'assistant/attempt');
    const checkpoint = events.find(e => e.type === 'user/message' && e.data.source.kind === 'compact-checkpoint');
    assert.ok(attempt.seq < checkpoint.seq);
    assert.equal(events.filter(e => e.type === 'assistant/message').length, 3);
  } finally { await fx.close(); }
});
}

test('a /relay goal survives multiple local checkpoints, with two real goal tools and a retry in the same 15 steps', async () => {
  const fx = await fixture({ local:true, maxCalls:31 });
  try {
    fx.ctx.on('agent/request-finish', ({reason}, next) =>
      reason.kind === 'error' && reason.failure.code === 'FIXTURE_RETRY' ? {kind:'retry'} : next());
    fx.setOnCall((_options, count) => {
      if (count === 2) return [{ type:'finish', reason:{kind:'error', failure:{code:'FIXTURE_RETRY', message:'offline retry'}} }];
      if (count === 3 || count === 4) return tool('get_goal', {});
    });
    const command = async line => (await fx.ctx.commands.execute(fx.agent, `/relay ${line}`, [], new AbortController().signal)).result;
    const result = await command('run 核对十五步与压缩后的原始目标');
    assert.equal(result.kind, 'success');
    assert.match(result.text, /不足 15 步/);
    await waitFor(() => fx.agent.status === 'idle' && fx.ctx.goals.get(fx.agent)?.activation === 'disarmed', 5000, 'local rounds');
    const events = fx.session.snapshotEvents();
    assert.deepEqual([...goalRoundSteps(fx.session)], [[1,15],[2,15]]);
    assert.equal(fx.calls.length, 31);
    assert.equal(events.filter(e => e.type === 'assistant/attempt').length, 1);
    assert.equal(events.filter(e => e.type === 'tool/result' && !e.data.error && !e.data.message.isError).length, 2);
    assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.kind === ROUND_SOURCE).length, 26);
    assert.ok(fx.session.surface.replaceGeneration >= 2);
    assert.ok(fx.calls.every(c => c.purpose !== 'compaction'));
    const objective = '核对十五步与压缩后的原始目标';
    const containsGoal = m => m.content.some(b => b.type === 'text' && b.text.includes(objective));
    const lost = fx.calls.flatMap((c, i) => c.messages.some(containsGoal) ? [] : [i + 1]);
    assert.deepEqual(lost, [], 'requests missing the goal text after compaction');
    assert.ok(events.filter(e => e.type === 'user/message' && e.data.source.kind === ROUND_SOURCE)
      .every(e => containsGoal(e.data)), 'each same-round continuation must identify its task');
    const memory = await command('memory');
    assert.match(memory.text, /核对十五步与压缩后的原始目标/);
    assert.doesNotMatch(memory.text, /仍在同一目标轮/);
  } finally { await fx.close(); }
});

test('a genuine update_goal after steering retains goal authority, wraps up and does not pad the final turn', async () => {
  const fx = await fixture({maxCalls:4});
  try {
    fx.setOnCall((_options, count) => {
      if (count === 2) return tool('get_goal', {});
      if (count === 3) {
        const {id,revision} = fx.ctx.goals.get(fx.agent);
        return tool('update_goal', {action:'complete', goal_id:id, revision});
      }
    });
    fx.ctx.goals.create(fx.agent, {objective:'test authorized completion',maxGoalRounds:2});
    await waitFor(() => fx.agent.status === 'idle' && fx.ctx.goals.get(fx.agent)?.activation === 'disarmed', 3000, 'tool completion');
    assert.equal(fx.ctx.goals.get(fx.agent).phase, 'complete');
    assert.deepEqual([...goalRoundSteps(fx.session)], [[1,4]]);
    assert.equal(fx.calls.length, 4);
    const messages = fx.session.snapshotEvents().filter(e => e.type === 'user/message');
    assert.equal(messages.filter(e => e.data.source.kind === ROUND_SOURCE).length, 1);
    assert.equal(messages.filter(e => e.data.source.kind === 'user').length, 0);
  } finally { await fx.close(); }
});

test('completion stops a short automatic round without forcing fifteen steps', async () => {
  const fx = await fixture({ maxCalls: 2 });
  try {
    fx.setOnCall(() => {
      const goal = fx.ctx.goals.get(fx.agent);
      if (goal?.phase === 'active') fx.ctx.goals.complete(fx.agent, { id: goal.id, revision: goal.revision });
    });
    fx.ctx.goals.create(fx.agent, { objective: 'complete during a model step', maxGoalRounds: 2 });
    await timeout(waitFor(() => fx.calls.length === 1, 2_000, 'completed goal model call'), 2_500, 'completed goal model call');
    await timeout(waitFor(() => fx.ctx.goals.get(fx.agent)?.phase === 'complete', 2_000,
      'completed goal lifecycle'), 2_500, 'completed goal lifecycle');
    const goal = fx.ctx.goals.get(fx.agent);
    assert.equal(goal?.phase, 'complete');
    assert.equal(goal?.roundsStarted, 1);
    assert.equal(fx.session.snapshotEvents().filter(event => event.type === 'step/start').length, 1);
    assert.equal(fx.calls.length, 1);
  } finally {
    await fx.close();
  }
});

test('max-tokens stops a short automatic round without forcing fifteen steps', async () => {
  const fx = await fixture({ response: 'max-tokens', maxCalls: 1 });
  try {
    fx.ctx.goals.create(fx.agent, { objective: 'stop on output token cap', maxGoalRounds: 2 });
    await timeout(waitFor(() => fx.calls.length === 1, 2_000, 'max-token goal model call'), 2_500, 'max-token goal model call');
    await timeout(waitFor(() => fx.agent.status === 'idle' && fx.ctx.goals.get(fx.agent)?.activation === 'disarmed',
      2_000, 'max-token goal lifecycle'), 2_500, 'max-token goal lifecycle');
    const events = fx.session.snapshotEvents();
    assert.equal(events.filter(event => event.type === 'step/start').length, 1);
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.ctx.goals.get(fx.agent)?.roundsStarted, 1);
    assert.equal(events.filter(event => event.type === 'turn/end').at(-1)?.data.reason.kind, 'max-tokens');
  } finally {
    await fx.close();
  }
});

test('user stop aborts a short automatic round without forcing fifteen steps', async () => {
  const fx = await fixture({ maxCalls: 2 });
  try {
    fx.setOnCall(() => fx.agent.cancel({ kind: 'user' }));
    fx.ctx.goals.create(fx.agent, { objective: 'stop the active round', maxGoalRounds: 2 });
    await timeout(waitFor(() => fx.agent.status === 'idle' && fx.session.snapshotEvents()
      .some(event => event.type === 'turn/end' && event.data.reason.kind === 'aborted'), 2_000,
      'user-stopped goal lifecycle'), 2_500, 'user-stopped goal lifecycle');
    assert.equal(fx.calls.length, 1);
    assert.equal(fx.session.snapshotEvents().filter(event => event.type === 'step/end').length, 1);
    assert.equal(fx.ctx.goals.get(fx.agent)?.activation, 'disarmed');
  } finally {
    await fx.close();
  }
});

test('an offline model error disarms a short automatic round without forcing fifteen steps', async () => {
  const fx = await fixture({ response: 'error', maxCalls: 1 });
  try {
    fx.ctx.goals.create(fx.agent, { objective: 'stop on model error', maxGoalRounds: 2 });
    await timeout(waitFor(() => fx.agent.status === 'idle' && fx.ctx.goals.get(fx.agent)?.activation === 'disarmed',
      2_000, 'error goal lifecycle'), 2_500, 'error goal lifecycle');
    const events = fx.session.snapshotEvents();
    assert.equal(fx.calls.length, 1);
    assert.equal(events.filter(event => event.type === 'step/end').length, 1);
    assert.equal(events.filter(event => event.type === 'turn/end').at(-1)?.data.reason.kind, 'error');
  } finally {
    await fx.close();
  }
});

test('human takeover gets its own ordinary turn and does not force the automatic round minimum', async () => {
  const fx = await fixture({ maxCalls: 2 });
  try {
    let takenOver = false;
    fx.setOnCall(() => {
      if (!takenOver) {
        takenOver = true;
        fx.agent.followup(user('human takeover: answer this ordinary request instead'));
      }
    });
    fx.ctx.goals.create(fx.agent, { objective: 'yield to human takeover', maxGoalRounds: 2 });
    await timeout(waitFor(() => fx.agent.status === 'idle' && fx.calls.length === 2, 2_000,
      'human takeover lifecycle'), 2_500, 'human takeover lifecycle');
    const rounds = goalRoundSteps(fx.session);
    assert.deepEqual([...rounds.keys()], [1]);
    assert.equal(rounds.get(1), 1);
    assert.equal(fx.calls.length, 2);
    assert.equal(fx.ctx.goals.get(fx.agent)?.activation, 'disarmed');
    assert.equal(fx.session.snapshotEvents().filter(event => event.type === 'user/message')
      .filter(event => event.data.source?.kind === 'user').length, 1);
  } finally {
    await fx.close();
  }
});

test('human steering racing a queued hint wins the step and preserves the goal for explicit resume', async () => {
  const fx = await fixture({maxCalls:2});
  try {
    let raced = false;
    fx.ctx.on('agent/turn-stopping', ({agent}) => {
      if (raced || !agent.inbox.nextStep.some(m => m.source.kind === ROUND_SOURCE)) return;
      raced = true;
      agent.steer(user('answer the user instead'));
    });
    const goal = fx.ctx.goals.create(fx.agent, {objective:'do not run automatically after takeover'});
    await waitFor(() => fx.agent.status === 'idle' && fx.ctx.goals.get(fx.agent)?.activation === 'disarmed', 3000, 'racing input');
    assert.equal(raced, true);
    assert.equal(fx.calls.length, 2);
    const current = fx.ctx.goals.get(fx.agent);
    assert.equal(current.revision, goal.revision);
    assert.equal(current.phase, 'active');
    assert.equal(current.roundsStarted, 1);
    const sources = fx.session.snapshotEvents().filter(e => e.type === 'user/message').map(e => e.data.source.kind);
    assert.deepEqual(sources.filter(s => s !== 'runtime-context'), ['goal','user']);
    assert.equal(fx.agent.inbox.hasPending, false);
  } finally { await fx.close(); }
});

test('minStepsPerRound:0 disables automatic padding', async () => {
  const fx = await fixture({ minStepsPerRound: 0, maxCalls: 4 });
  try {
    fx.ctx.goals.create(fx.agent, { objective: 'disable round padding', maxGoalRounds: 2 });
    await timeout(waitFor(() => {
      const goal = fx.ctx.goals.get(fx.agent);
      return goal?.phase === 'blocked' && goal.blockedReason?.code === 'round-limit';
    }, 5_000, 'two unpadded automatic goal rounds and round-limit blocker'), 5_500, 'goal driver');
    const rounds = goalRoundSteps(fx.session);
    assert.deepEqual([...rounds.values()], [1, 1]);
    assert.equal(fx.calls.length, 2);
  } finally {
    await fx.close();
  }
});
