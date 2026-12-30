import assert from 'node:assert/strict';
import test from 'node:test';
import { apply, Config } from '../index.js';
import manifest from '../package.json' with { type: 'json' };
import { historyProjection } from '../src/history.js';

async function fixture(overrides = {}, services = {}) {
  const entries = new Map();
  const listeners = new Map();
  const commands = new Map();
  const effects = [];
  const dispatched = [];
  const profiles = { xingchiap: { api: "openai-responses" }, other: { api: "openai-completions" } };
  services.settings ??= { describe: () => [{ ns: "adapter", value: { providers: profiles } }] };
  let opened = false;
  let closed = false;
  const ctx = {
    logger: { info() {} },
    get(name) { return services[name]; },
    sessionProjections: { async register() { return { stateOf: session => session.history ?? { nodes: [], assistants: 0 } }; } },
    storageDomain: {
      async open(spec) {
        opened = true;
        assert.equal(spec.name, 'session_relay');
        return {
          table(name) {
            assert.equal(name, 'sessions');
            return {
              get: key => entries.get(key),
              async put(key, record) {
                if (closed) throw new Error('write after close');
                entries.set(key, spec.tables.sessions.valueSchema.parse(record));
              },
            };
          },
          async close() { closed = true; },
        };
      },
    },
    effect(fn) { effects.push(fn); },
    on(event, handler) { listeners.set(event, handler); },
    commands: { register(definition) { commands.set(definition.name, definition); } },
    llm: {
      profiles,
      listProviders: () => Object.keys(profiles).map(id => ({ id })),
      listConfigurableProviders: () => Object.keys(profiles).map(provider => ({ provider, settingsNs: "adapter", settingsPath: ["providers", provider] })),
      stream(options) {
        return listeners.get('llm/stream')(options, async function* () {
          assert.equal(closed, false);
          dispatched.push(options);
          yield { type: 'text-delta', index: 0, text: 'ok' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        });
      },
    },
  };
  const config = Config({ ...overrides });
  await apply(ctx, config);
  async function command(rawInput, provider = 'xingchiap') {
    return commands.get('relay').handler({
      rawInput,
      signal: new AbortController().signal,
      agent: { session: { id: 'local' }, model: { current: () => ({ provider, model: 'example' }) } },
    });
  }
  async function dispose() {
    for (const effect of effects.toReversed()) {
      const cleanup = effect();
      if (typeof cleanup === 'function') await cleanup();
    }
  }
  return { ctx, config, command, dispose, commands, listeners, entries, dispatched, get opened() { return opened; }, get closed() { return closed; } };
}

async function collect(stream) {
  const chunks = [];
  for await (const item of stream) chunks.push(item);
  return chunks;
}

test('disabled configuration does not register hooks or open storage', async () => {
  const host = await fixture({ enabled: false });
  assert.equal(host.opened, false);
  assert.equal(host.listeners.size, 0);
  assert.equal(host.commands.size, 0);
});

test('new routes and protocol changes are detected without a restart', async () => {
  const host = await fixture();
  const llm = host.ctx.llm;
  const options = { provider: "new", model: "future", sessionId: "local", messages: [] };
  await collect(llm.stream(options));
  llm.profiles.new = { api: "openai-responses" };
  await collect(llm.stream(options));
  llm.profiles.new.api = "anthropic-messages";
  await collect(llm.stream(options));
  assert.equal(host.dispatched[0], options);
  assert.notEqual(host.dispatched[1].sessionId, "local");
  assert.equal(host.dispatched[2], options);
  assert.equal(host.entries.size, 1);
  await host.dispose();
});

test('host command reports status and prepares a fresh next-request identity', async () => {
  const host = await fixture();
  assert.equal(host.config.compactAfterTokens, 200_000);
  assert.ok((await host.command('status')).text.includes(`${(200_000).toLocaleString()} tokens`));
  assert.ok(host.commands.get('relay').input?.hint, 'Web clients need an input declaration to route subcommands');
  assert.match((await host.command('')).text, /90\/100/);
  const options = Object.freeze({ provider: 'xingchiap', model: 'example', sessionId: 'local', messages: [] });
  await collect(host.ctx.llm.stream(options));
  assert.match((await host.command('status')).text, /1\/90/);
  assert.equal((await host.command('rotate')).kind, 'success');
  await collect(host.ctx.llm.stream(options));
  assert.notEqual(host.dispatched[0].sessionId, host.dispatched[1].sessionId);
  assert.match((await host.command('status')).text, /累计 2 次/);
  assert.equal(options.sessionId, 'local');
  await host.dispose();
  assert.equal(host.closed, true);
});

test('commands give clear help and leave an unmanaged provider untouched', async () => {
  const host = await fixture();
  assert.equal((await host.command('nonsense')).kind, 'error');
  assert.match((await host.command('help')).text, /工具后续请求/);
  assert.match((await host.command('status')).text, /压缩后端未就绪/);
  assert.match((await host.command('status', 'other')).text, /历史压缩已启用.*\n标识轮换：.*跳过服务端轮换/);
  assert.match((await host.command("rotate", "other")).text, /跳过服务端轮换/);
  assert.equal(host.entries.size, 0);
  await host.dispose();
});

test('unload aborts and drains an open stream before closing storage', async () => {
  const host = await fixture();
  const stream = host.ctx.llm.stream({ provider: 'xingchiap', model: 'example', sessionId: 'local', messages: [] })[Symbol.asyncIterator]();
  await stream.next();
  const disposal = host.dispose();
  assert.equal(host.dispatched[0].signal.aborted, true);
  assert.equal(host.closed, false);
  await stream.return();
  await disposal;
  assert.equal(host.closed, true);
});

test('fractional thresholds are rejected before activation', async () => {
  await assert.rejects(fixture({ rotateAfter: 1.5 }), /rotateAfter/);
  await assert.rejects(fixture({ compactAfter: 100 }), /compactAfter/);
  await assert.rejects(fixture({ retainAssistants: 90 }), /retainAssistants/);
  for (const minStepsPerRound of [-1, 1.5, 61]) await assert.rejects(fixture({ minStepsPerRound }), /minStepsPerRound/);
});

test('round minimum is independent of history and memory and visible before starting work', async () => {
  for (const min of [undefined, 0, 21]) {
    const host = await fixture({ compactHistory:false, taskMemory:false, ...(min !== undefined && { minStepsPerRound:min }) });
    try {
      assert.equal(host.config.minStepsPerRound, min ?? 15);
      assert.equal(host.listeners.has('agent/turn-stopping'), min !== 0);
      for (const command of ['status','help']) {
        const {text} = await host.command(command);
        assert.equal(text.split('\n')[0], `会话接力 v${manifest.version}`);
        assert.match(text, min === 0 ? /同轮追加已关闭/ : new RegExp(`不足 ${min ?? 15} 步`));
        if (min !== 0) assert.match(text, /普通对话.*费用/);
      }
    } finally { await host.dispose(); }
  }
});

function oldSession(count = 101) {
  const nodes = [{ seq: 0, type: 'system/message', calls: 0 }];
  for (let i = 0; i < count; i++) {
    nodes.push({ seq: i * 2 + 1, type: 'user/message', calls: 0 });
    nodes.push({ seq: i * 2 + 2, type: 'assistant/message', calls: 0 });
  }
  return {
    history: { nodes, assistants: count }, surface: { replaceGeneration: 0 },
    eventAt(seq) {
      const type = this.history.nodes.find(node => node.seq === seq)?.type;
      const content = [{ type: 'text', text: `record ${seq}` }];
      return { seq, type, data: type === 'user/message' ? { role: 'user', content } : { message: { role: 'assistant', content } } };
    },
    append(type, data, intent) {
      const event = { seq: 10000 + this.surface.replaceGeneration, type, data, ...intent };
      this.history = historyProjection.apply(this.history, event);
      this.surface.replaceGeneration++;
      return event;
    },
  };
}

test('pre-step compacts managed history before admission and preserves the complete decision', async () => {
  const session = oldSession();
  let compacted = 0;
  const host = await fixture({}, { compaction: { async compactRegion(start, end, agent) {
    compacted++;
    assert.equal(agent.session, session);
    assert.equal(start, 1);
    assert.equal(end, 160);
    session.history = { nodes: session.history.nodes.slice(161), assistants: 21 };
    session.surface.replaceGeneration++;
  } } });
  const decision = Object.freeze({ kind: 'enter', messages: Object.freeze([]), startsRequestSeries: true });
  const actual = await host.listeners.get('agent/pre-step')({ agent: { session },
    modelSelection: { provider: 'xingchiap' }, signal: new AbortController().signal }, async () => {
      assert.equal(session.history.assistants, 21, 'native pressure hooks see already-bounded history');
      return decision;
    });
  assert.equal(actual, decision);
  assert.equal(compacted, 1);
  assert.equal(host.dispatched.length, 0, 'summary is owned by the backend; the oversized main request has not been dispatched');
  await host.dispose();
});

test('unexpected q refusal behind a different route stays scoped to the session, turn and summary context', async () => {
  const session = oldSession(90);
  const agent = { session, options: { provider: 'other', model: 'first' } };
  let attempts = 0;
  const host = await fixture({}, { compaction: { async compactRegion() {
    attempts++;
    throw Object.assign(new Error('q API error (400): {"code":"invalid_request_error","message":"本站不支持上下文压缩"}'),
      { code: 'INVALID_REQUEST' });
  } } });
  try {
    const handler = host.listeners.get('agent/pre-step');
    const payload = { agent, turn: 0, signal: new AbortController().signal };
    const enter = { kind: 'enter', messages: [{ id: 'original' }], startsRequestSeries: true };
    const reject = { kind: 'reject' };
    let admissions = 0;
    assert.equal(await handler(payload, async () => { admissions++; return enter; }), enter);
    assert.equal(admissions, 1);
    assert.equal(session.history.assistants, 20, 'an exact rejection must locally reduce, not just skip');
    assert.equal(attempts, 1, 'the post-admission check does not retry the refusal');
    session.history = oldSession(91).history;
    assert.equal(await handler(payload, async () => reject), reject);
    assert.equal(attempts, 1, 'another step in the same turn does not retry');
    assert.equal(session.history.assistants, 20);
    session.history = oldSession(90).history;
    await handler({ ...payload, turn: 1 }, async () => enter);
    assert.equal(attempts, 2, 'a new turn may try again');
    agent.options.model = 'second';
    session.history = oldSession(90).history;
    await handler({ ...payload, turn: 1 }, async () => enter);
    assert.equal(attempts, 3, 'switching the summary context invalidates the skip');
    await handler({ ...payload, turn: 1, agent: { ...agent, session: oldSession(90) } }, async () => enter);
    assert.equal(attempts, 4, 'another session is independent');
    const downstreamFailure = new Error('downstream failure');
    await assert.rejects(handler({ ...payload, turn: 1 }, async () => { throw downstreamFailure; }),
      error => error === downstreamFailure);
  } finally { await host.dispose(); }
});

test('q route skips the compaction transaction before the provider is called', async () => {
  const session = oldSession(90);
  session.requestHeader = () => ({ config: { provider: 'q', model: 'gpt-6.3-astra' } });
  let calls = 0;
  const host = await fixture({}, { compaction: { async compactRegion() { calls++; } } });
  const agent = { session, options: { provider: 'q', model: 'gpt-6.3-astra' } };
  try {
    const handler = host.listeners.get('agent/pre-step');
    const decision = { kind: 'enter', messages: [] };
    assert.equal(await handler({ agent, turn: 0, signal: new AbortController().signal }, async () => decision), decision);
    assert.equal(calls, 0);
    assert.equal(session.history.assistants, 20);
    for (const provider of ['q', 'qq', 'qqqq']) assert.match((await host.command('status', provider)).text, /已启用本地交接/);
    for (const provider of ['qqq', 'qqqq-proxy', 'other']) assert.doesNotMatch((await host.command('status', provider)).text, /已启用本地交接/);
  } finally { await host.dispose(); }
});

test('only the matching local route can recover an explicit English compaction refusal', async () => {
  const host = await fixture({}, { tokenMeter: { measure(session) {
    const nodes = session.history.nodes.map(({ seq }) => ({ seq, tokens: 600 }));
    return { nodes, totalTokens: 600 * nodes.length };
  } } });
  try {
    const handler = host.listeners.get('agent/request-finish');
    const message = 'Context compaction is not supported. Start a new session to continue. Completed turns will still count toward your pass rate.';
    for (const provider of ['qq', 'qqqq']) {
      const session = oldSession(8);
      const dispatch = (detail, route = provider, overrides = {}) => handler({
        agent: { session }, config: { provider }, turn: 1, step: 1, signal: new AbortController().signal,
        reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', status: 400,
          message: `${route} API error (400): ${JSON.stringify(detail)}`, ...overrides } },
      }, async () => undefined);
      const refusal = { code: 'invalid_request_error', message, type: 'invalid_request_error' };
      assert.equal(await dispatch(refusal, 'q'), undefined);
      assert.equal(await dispatch(refusal, provider, { status: 429 }), undefined);
      assert.equal(await dispatch(refusal, provider, { code: 'RATE_LIMIT' }), undefined);
      assert.equal(await dispatch({ ...refusal, code: 'invalid_parameter' }), undefined);
      assert.equal(await dispatch({ ...refusal, message: 'Invalid parameter: ' + message }), undefined);
      assert.equal(await dispatch({ ...refusal, message: 'Context compaction is not supported for this parameter' }), undefined);
      assert.equal(session.surface.replaceGeneration, 0);
      assert.deepEqual(await dispatch(refusal), { kind: 'retry' });
      assert.equal(await dispatch(refusal), undefined);
      assert.equal(session.surface.replaceGeneration, 1);
    }
  } finally { await host.dispose(); }
});

test('non-Responses selection runs token-pressure compaction before model admission', async () => {
  const session = oldSession(10);
  let compacted = 0;
  const engine = { async compactRegion(_start, _end, agent) {
    compacted++;
    agent.session.history = oldSession(5).history;
    agent.session.surface.replaceGeneration++;
  } };
  const host = await fixture({}, {
    compaction: engine,
    tokenMeter: { measure(actual) {
      const pressureTokens = actual.history.assistants > 5 ? 200_000 : 180_000;
      return { totalTokens: pressureTokens, nodes: actual.history.nodes.map(node => ({ seq: node.seq, tokens: 1000 })) };
    } },
  });
  const decision = { kind: 'enter', messages: [] };
  await host.listeners.get('agent/pre-step')({ agent: { session }, modelSelection: { provider: 'other', model: 'other-model' },
    signal: new AbortController().signal }, async () => decision);
  assert.equal(compacted, 1);
  assert.equal(session.history.assistants, 5);
  await host.dispose();
});

test('any model with oversized history fails before downstream requests without a backend', async () => {
  const host = await fixture();
  const handler = host.listeners.get('agent/pre-step');
  const payload = { agent: { session: oldSession() }, modelSelection: { provider: 'other' }, signal: new AbortController().signal };
  const enter = { kind: 'enter', messages: [] };
  await assert.rejects(handler(payload, async () => enter), /compaction backend/);
  payload.modelSelection.provider = 'xingchiap';
  let downstream = false;
  await assert.rejects(handler(payload, async () => { downstream = true; return enter; }), /compaction backend/);
  assert.equal(downstream, false);
  payload.agent.session = oldSession(20);
  const reject = { kind: 'reject' };
  assert.equal(await handler(payload, async () => reject), reject);
  assert.equal(host.dispatched.length, 0);
  await host.dispose();
});

test('pre-step rechecks history after downstream hooks and keeps a rejected decision intact', async () => {
  const session = oldSession();
  let compacted = 0;
  const host = await fixture({}, { compaction: { async compactRegion(start, end, agent) {
    compacted++;
    agent.session.history = oldSession(21).history;
    agent.session.surface.replaceGeneration++;
  } } });
  const payload = { agent: { session }, modelSelection: { provider: 'xingchiap' }, signal: new AbortController().signal };
  const enter = { kind: 'enter', messages: [{ id: 'admitted-input' }], startsRequestSeries: true };
  assert.equal(await host.listeners.get('agent/pre-step')(payload, async () => {
    assert.equal(compacted, 1);
    session.history = oldSession(101).history;
    return enter;
  }), enter);
  assert.equal(compacted, 2);
  session.history = oldSession(101).history;
  const reject = { kind: 'reject' };
  assert.equal(await host.listeners.get('agent/pre-step')(payload, async () => reject), reject);
  assert.equal(compacted, 3, 'history maintenance precedes admission even when a later hook rejects the step');
  await host.dispose();
});

test('history guard resolves the agent-scoped backend when the host has none', async () => {
  const session = oldSession();
  let compacted = 0;
  const engine = { async compactRegion(start, end, agent) {
    compacted++;
    assert.equal(agent.session, session);
    session.history = oldSession(21).history;
    session.surface.replaceGeneration++;
  } };
  const host = await fixture();
  let measured = 0;
  const agent = { session, ctx: { get(name) {
    if (name === 'compaction') return engine;
    assert.equal(name, 'tokenMeter');
    return { measure(actual) { assert.equal(actual, session); measured++;
      return { nodes: session.history.nodes.map(node => ({ seq: node.seq, tokens: 10 })) }; } };
  } } };
  const enter = { kind: 'enter', messages: [] };
  assert.equal(await host.listeners.get('agent/pre-step')({ agent, modelSelection: { provider: 'xingchiap' },
    signal: new AbortController().signal }, async () => enter), enter);
  assert.equal(compacted, 1);
  assert.equal(measured, 3, 'the agent-scoped token meter checks pressure before and after admission');
  await host.dispose();
});

test('only a failed attempt may enter local recovery; other decisions pass through unchanged', async () => {
  const host = await fixture();
  try {
    const finish = host.listeners.get('agent/request-finish');
    assert.equal(typeof finish, 'function');
    const decision = { kind: 'retry', beforeResend: async () => {} };
    let delegated = 0;
    for (const reason of [{ kind: 'stop' }, { kind: 'tool-calls' }, { kind: 'max-tokens', maxTokens: 42 },
      { kind: 'aborted', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } }]) {
      const agent = { get session() { assert.fail('must not inspect or rewrite history'); } };
      const payload = { agent, reason, config: { provider: 'qq' }, signal: new AbortController().signal };
      assert.equal(await finish(payload, async () => { delegated++; return decision; }), decision);
    }
    assert.equal(delegated, 4);
  } finally { await host.dispose(); }
});

test('history compaction can be disabled independently of identity rotation', async () => {
  const host = await fixture({ compactHistory: false });
  const decision = {kind:'enter',messages:[]};
  assert.equal(await host.listeners.get('agent/pre-step')({agent:{session:oldSession()}},async()=>decision),decision);
  assert.equal(host.listeners.has('agent/request-finish'), false);
  assert.match((await host.command('status')).text, /历史压缩已关闭/);
  await host.dispose();
});

test('a long goal can still pause after history is disabled, but cannot be resumed or recreated', async () => {
  let goal = { id: 'test', revision: 1, maxGoalRounds: Number.MAX_SAFE_INTEGER, roundsStarted: 0,
    phase: 'active', activation: 'armed', objective: '验收' };
  const host = await fixture({ compactHistory: false }, { goals: {
    get: () => goal,
    pause: () => (goal = { ...goal, phase: 'paused', activation: 'disarmed', revision: 2 }),
    resume: () => assert.fail('must not resume unprotected long runs'),
    create: () => assert.fail('must not create unprotected long runs'),
  } });
  try {
    assert.equal((await host.command('pause')).kind, 'success');
    assert.match((await host.command('resume')).text, /先开启历史维护/);
    assert.match((await host.command('status')).text, /先开启历史维护/);
    goal = undefined;
    assert.equal((await host.command('run --long 验收')).kind, 'error');
  } finally { await host.dispose(); }
});

test('standalone route, mixed catalog, explicit override and failed settings lookup', async () => {
  const { responsesDetector } = await import('../src/protocol.js');
  const provider = 'mixed';
  const profile = { provider };
  const ctx = {
    llm: {
      listConfigurableProviders: () => [{ provider, settingsNs: 'row', settingsPath: [], declared: false }],
      listProviders: () => [{ id: provider }],
    },
    get: () => ({ describe: ({ redactSecrets }) => redactSecrets ? [{ ns: 'row', value: profile }] : [] }),
  };
  const supports = responsesDetector(ctx, () => [
    { id: 'a', api: 'openai-responses' }, { id: 'b', api: 'openai-completions' },
  ]);
  assert.equal(supports({ provider, model: 'a' }), true);
  assert.equal(supports({ provider, model: 'b' }), false);
  assert.equal(supports({ provider, model: 'unknown' }), false);
  profile.api = 'anthropic-messages';
  assert.equal(supports({ provider, model: 'a' }), false);
  ctx.get = () => { throw new Error('offline'); };
  assert.equal(supports({ provider, model: 'a' }), false);
});
