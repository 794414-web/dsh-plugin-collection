import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// Optional cross-package check: place both source trees side by side, install
// relay's dependencies and run scripts/test-installed.ps1 -TestFiles 'coexist.integration.mjs'.
// Never import history.integration.mjs: its optional live gateway is not part of this fixture.
const sibling = new URL('../../dsh-stream-recovery/', import.meta.url);
if (!existsSync(sibling)) {
  test.skip('coexistence requires a sibling dsh-stream-recovery checkout', () => {});
} else {
  assert.ok(process.env.DSH_INSTALL_DIR, 'Use the installed DSH runtime via scripts/test-installed.ps1');
  const installed = createRequire(pathToFileURL(resolve(process.env.DSH_INSTALL_DIR, 'package.json')));
  const load = name => import(pathToFileURL(installed.resolve(`@deepseek-ai/${name}`)).href);
  const { Context } = await load('cordis');
  const { LlmRuntime, LlmAdapter } = await load('dsh-llm');
  const { buildSessionHeader, checkSessionLog } = await load('dsh-session');
  const { SessionDataService, ArraySessionData } = await load('dsh-session-data');
  const { SessionStore } = await load('dsh-session-store');
  const { SessionProjectionRegistry } = await load('dsh-session-projection');
  const { TokenMeter } = await load('dsh-token-meter');
  const { BasicCompactionEngine } = await load('dsh-compaction-basic');
  const { CommandRuntime } = await load('dsh-commands');
  const relay = await import('../index.js');
  const recovery = await import(new URL('index.js', sibling));
  const { createRelay } = await import('../src/relay.js');
  const { RequestBudget } = await import('../src/budget.js');

  class MemoryData extends SessionDataService {
    async createData(header, { seed, inheritedEventCount, signal }) {
      signal?.throwIfAborted();
      return new ArraySessionData(checkSessionLog(header.id, header, seed, inheritedEventCount, 'snapshot'), this);
    }
    async open() { assert.fail('Do not open stored sessions'); }
  }

  async function fixture(t, order, { provider = 'qq', native = true } = {}) {
    const ctx = new Context();
    const controller = new AbortController();
    const calls = [];
    let data;
    t.after(async () => {
      controller.abort();
      try { await ctx.fiber.dispose(); }
      finally { await data?.close(); }
      assert.deepEqual(calls, [], 'no requests may reach even the offline adapter');
    });
    await ctx.plugin(MemoryData);
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionProjectionRegistry);
    await ctx.plugin(LlmRuntime);
    class OfflineOnly extends LlmAdapter {
      async resolveModel(provider, id) {
        return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 1000000 } };
      }
      async *stream(options) {
        calls.push(options.purpose);
        assert.fail('Unexpected adapter dispatch');
      }
    }
    ctx.llm.registerAdapter([provider], new OfflineOnly());
    await ctx.plugin(TokenMeter);
    if (native) await ctx.plugin(BasicCompactionEngine, { auto: true, maxTokens: 2048 });
    await ctx.plugin(CommandRuntime);
    const records = new Map();
    ctx.provide('storageDomain', { async open() { return {
      table: () => ({ get: key => records.get(key), async put(key, value) { records.set(key, value); } }),
      async close() {},
    }; } });
    data = await ctx.sessionData.create(buildSessionHeader(randomUUID()));
    const session = ctx.sessions.prepare(data, { mode: 'create' });
    await data.flush();
    await ctx.effect(() => ctx.sessions.enter(session));
    ctx.sessions.announce(session);
    const options = { provider, model: 'offline-only' };
    const agent = { ctx, id: session.id, session, options, model: { current: () => options } };
    ctx.provide('agents', { get: id => id === agent.id ? agent : undefined });
    const fibers = [];
    async function install(relayConfig = {}) {
      for (const plugin of order) fibers.push(await ctx.plugin(plugin, plugin === relay ? relayConfig : {}));
    }
    async function unload() {
      while (fibers.length) await fibers.pop().dispose();
    }
    await install();
    session.append('request/header', { reason: 'initial', header: { config: { ...options, maxTokens: 64 } } });
    session.append('turn/start', { turn: 0 });
    session.append('step/start', { turn: 0, step: 0 });
    session.append('system/message', { turn: 0, step: 0, message: { id: randomUUID(), role: 'system',
      source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'Keep task facts.' }] } }, { surfaceOp: 'append' });
    function user(text) {
      session.append('user/message', { id: randomUUID(), role: 'user', source: { kind: 'user' },
        content: [{ type: 'text', text }] }, { surfaceOp: 'append' });
    }
    for (let i = 0; i < 16; i++) {
      user(`Preserve task ${i}.`);
      session.append('assistant/message', { turn: 0, step: 0, message: { id: randomUUID(), role: 'assistant',
        source: { kind: 'model', ...options }, content: [{ type: 'text', text: `Task ${i}: offline progress. `.repeat(40) }] },
        stream: [] }, { surfaceOp: 'append' });
    }
    user('Continue this task.');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const payload = { agent, turn: 0, step: 0, signal: controller.signal };
    async function dispatch(failure) {
      // Let the waterfall schedule a retry before advancing the two-second backoff.
      const [result] = await Promise.all([
        ctx.waterfall('agent/request-finish', {
          ...payload, config: options, reason: { kind: 'error', failure }, retryPolicy: undefined,
        }, async () => undefined),
        setImmediate().then(() => t.mock.timers.tick(2000)),
      ]);
      return result;
    }
    const preStep = (messages, next) => ctx.waterfall('agent/pre-step', {
      ...payload, step: 1, modelSelection: options, messages,
    }, next);
    const tokens = () => ctx.tokenMeter.measure(session).totalTokens;
    const retries = () => session.snapshotEvents().filter(e => e.type.startsWith('llm/retry')).map(e => e.type);
    return { session, dispatch, tokens, retries, preStep, install, unload };
  }

  const outage = { code: 'SERVER', status: 503, message: 'unavailable' };
  const refusal = provider => ({ code: 'INVALID_REQUEST', status: 400,
    message: `${provider} API error (400): {"code":"invalid_request_error","message":"本站不支持上下文压缩，请直接新开一个会话继续"}` });

  for (const order of [[relay, recovery], [recovery, relay]]) {
    const label = order.map(plugin => plugin.name).join(' → ');
    test(`${label}: managed remote summary attempts share a single retry cap and the local budget`, async t => {
      const ctx = new Context();
      await ctx.plugin(LlmRuntime);
      const seen = [], table = new Map();
      const budget = new RequestBudget({get: k => table.get(k), put: async (k,v) => table.set(k,v)}, {rotateAfter: 3});
      const managed = createRelay({llm:ctx.llm,budget,supports:()=>true});
      t.after(async()=>{ await ctx.fiber.dispose(); await budget.close(); });
      ctx.provide('agents',{get:()=>undefined});
      class FailingSummary extends LlmAdapter {
        async resolveModel(provider,id) { return {provider,id,name:id,inputModalities:['text'],context:{contextWindow:100000}}; }
        async *stream(o) {
          seen.push(o.sessionId);
          yield {type:'finish',reason:{kind:'error', failure: seen.length < 6 ? outage : {code:'AUTH',status:401,message:'guard limit'}}};
        }
      }
      ctx.llm.registerAdapter(['fake-remote'], new FailingSummary());
      for (const plugin of order) {
        if (plugin === recovery) await ctx.plugin(recovery, {});
        else ctx.on('llm/stream',managed.middleware,{prepend:true});
      }
      t.mock.timers.enable({apis:['setTimeout']});
      const result = Array.fromAsync(ctx.llm.stream({purpose:'compaction',provider:'fake-remote',model:'offline',
        sessionId:'local-1',messages:[{role:'user',content:[{type:'text',text:'test'}]}]}));
      for (let i=0;i<9;i++) { await setImmediate(); t.mock.timers.tick(2000); }
      const chunks = await result;
      assert.equal(seen.length,4,'initial request + at most 3 retries, even across forwarded shallow copies');
      assert.equal(table.size,1,'must not allocate a budget for an alias');
      assert.equal(budget.status('fake-remote','local-1').totalRequests,4);
      assert.equal(new Set(seen).size,2,'rotate only when the local session reaches 3');
      assert.equal(chunks.length,1);
      assert.equal(chunks[0].reason.failure.status,503);
    });
    for (const provider of ['q', 'qq']) {
      test(`${label}: ${provider} refusal retries only once after a durable local reduction`, async t => {
        const { session, dispatch, tokens, retries } = await fixture(t, order, { provider });
        const failure = refusal(provider);
        const before = tokens();
        assert.deepEqual(await dispatch(failure), { kind: 'retry' });
        assert.ok(tokens() < before, 'a retry must not resend the same oversized history');
        assert.equal(session.surface.replaceGeneration, 1);
        assert.ok(session.deriveMessages().some(m => m.source.kind === 'compact-checkpoint'));
        assert.equal(await dispatch(failure), undefined, 'same step was already recovered');
        assert.equal(session.surface.replaceGeneration, 1);
        assert.deepEqual(retries(), []);
      });
    }

    for (const failure of [
      { code: 'INVALID_REQUEST', status: 400, message: 'invalid input' },
      { code: 'INVALID_API_KEY', status: 401, message: 'unauthorized' },
      { code: 'PIRTEN_DELIVERY_UNCERTAIN', message: 'ECONNRESET after delivery' },
    ]) {
      test(`${label}: ${failure.code} does not retry or rewrite history`, async t => {
        const { session, dispatch, retries } = await fixture(t, order);
        assert.equal(await dispatch(failure), undefined);
        assert.deepEqual(retries(), []);
        assert.equal(session.surface.replaceGeneration, 0);
      });
    }

    test(`${label}: a transient failure still schedules one recovery`, async t => {
      const { dispatch, retries } = await fixture(t, order);
      assert.deepEqual(await dispatch(outage), { kind: 'retry' });
      assert.deepEqual(retries(), ['llm/retry', 'llm/retry-started']);
    });

    for (const native of [true, false]) {
      test(`${label}: ${native ? 'native engine' : 'local fallback'} owns context overflow`, async t => {
        const { session, dispatch, tokens, retries } = await fixture(t, order, { native });
        const overflow = { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'context_length_exceeded' };
        const before = tokens();
        assert.deepEqual(await dispatch(overflow), { kind: 'retry' });
        assert.ok(tokens() < before);
        assert.equal(await dispatch(overflow), undefined, 'do not retry past the owner’s limit');
        assert.equal(session.surface.replaceGeneration, 1);
        const bracket = session.snapshotEvents().filter(e => e.type.startsWith('compaction/')).map(e => e.type);
        assert.deepEqual(bracket, native ? ['compaction/start', 'compaction/summary', 'compaction/end'] : []);
        assert.deepEqual(retries(), []);
      });
    }

    test(`${label}: unload removes both handlers; re-enable preserves downstream message IDs`, async t => {
      const { session, dispatch, retries, preStep, install, unload } = await fixture(t, order);
      await unload();
      assert.equal(await dispatch(outage), undefined);
      assert.equal(await dispatch(refusal('qq')), undefined);
      assert.equal(session.surface.replaceGeneration, 0);
      await install({ compactAfter: 12, retainAssistants: 4 });
      const draft = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue.' }] };
      const admitted = Object.freeze({ kind: 'enter', startsRequestSeries: true,
        messages: [Object.freeze({ ...draft, id: randomUUID() })] });
      assert.equal(await preStep([draft], async () => admitted), admitted);
      assert.equal(session.surface.replaceGeneration, 1, 'relay sees the existing session after reload');
      assert.deepEqual(await dispatch(outage), { kind: 'retry' });
      assert.deepEqual(retries(), ['llm/retry', 'llm/retry-started']);
    });
  }
}
