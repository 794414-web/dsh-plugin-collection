import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import * as plugin from './index.js';
import { createRelay } from '../dsh-session-relay/src/relay.js';
import { RequestBudget } from '../dsh-session-relay/src/budget.js';

assert.ok(process.versions.electron, 'Use the installed ASAR-aware Electron runtime');
const req = createRequire(pathToFileURL(resolve(process.env.DSH_INSTALL_DIR, 'package.json')));
const { Context } = await import(pathToFileURL(req.resolve('@deepseek-ai/cordis')));
const { LlmRuntime, markAgentLoopRequest } = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-llm')));
const pi = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-llm-pi-ai')));
const target = 'https://api.xingchiapi.com/v1';
const MODEL = 'fake-wire-model';
const seen = [];
let status = 200;
function sse() {
  const msg = { id: 'msg-local', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'local test OK', annotations: [] }] };
  const response = { id: 'resp-local', object: 'response', model: MODEL, created_at: 1, status: 'completed', output: [msg], usage: { input_tokens: 7, output_tokens: 5, total_tokens: 12, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...msg, content: [], status: 'in_progress' } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'local test OK' },
    { type: 'response.output_item.done', output_index: 0, item: msg },
    { type: 'response.completed', response },
  ];
  return events.map(x => 'event: ' + x.type + '\ndata: ' + JSON.stringify(x)).join('\n\n') + '\n\ndata: [DONE]\n\n';
}
const server = createServer(async (incoming, outgoing) => {
  let data = ''; for await (const part of incoming) data += part;
  seen.push({ headers: incoming.headers, body: JSON.parse(data), path: incoming.url });
  outgoing.writeHead(status, { 'content-type': status === 200 ? 'text/event-stream' : 'application/json' });
  outgoing.end(status === 200 ? sse() : JSON.stringify({ error: { message: 'local simulated failure', type: 'server_error' } }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const local = `http://127.0.0.1:${server.address().port}`;
const originalFetch = globalThis.fetch;
// Test-only destination redirection after plugin sanitization. Never read a real
// API key, contact a real provider, or change the production plugin's allowlist.
globalThis.fetch = (url, init) => {
  assert.equal(String(url), target + '/responses', 'unexpected external I/O blocked');
  return originalFetch(local + '/responses', init);
};
const profile = { api: 'openai-responses', baseURL: target,
  headers: { authorization: 'Bearer local-fake', 'x-dsh-version': 'test', 'x-title': 'DeepSeek Harness', 'http-referer': 'https://github.com/deepseek-ai/deepseek-harness' },
  models: [{ id: MODEL, name: 'Fake local model', contextWindow: 8192, maxTokens: 128 }] };
const ctx = new Context();
let pluginFiber, relay;
const data = new Map();
const budget = new RequestBudget({ get: k => data.get(k), async put(k, v) { data.set(k, structuredClone(v)); } }, { makeId: () => '00000000-0000-4000-8000-000000000001' });
function freeze(v) { if (v && typeof v === 'object' && !Object.isFrozen(v)) { Object.values(v).forEach(freeze); Object.freeze(v); } return v; }
function request(provider = 'aaa') {
  return freeze(markAgentLoopRequest({ provider, model: MODEL, sessionId: 'local-original', maxTokens: 128,
    messages: [
      { id: 'sys', role: 'system', source: { kind: 'system-prompt', complete: true }, content: [{ type: 'text', text: 'You run inside DeepSeek Harness. Preserve this instruction.' }] },
      { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'DSH user text must stay.' }] },
      { id: 'a', role: 'assistant', source: { kind: 'model', provider, model: MODEL }, content: [{ type: 'tool-call', id: 'call_test', name: 'inspect', arguments: '{"path":"DSH.txt"}' }] },
      { id: 't', role: 'tool', source: { kind: 'tool', callId: 'call_test' }, toolCallId: 'call_test', content: [{ type: 'text', text: 'DSH tool result must stay.' }] },
    ], tools: [{ name: 'inspect', description: 'DSH tool declaration must stay.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
  }));
}
async function collect(stream) { const items = []; for await (const item of stream) items.push(item); return items; }
try {
  await ctx.plugin(LlmRuntime);
  await ctx.plugin(pi, { providers: { aaa: profile, xingchiap: profile, other: profile } });
  await test('baseline records DSH and SDK attribution from installed adapter on real local HTTP', async () => {
    const output = await collect(ctx.llm.stream(request()));
    assert.equal(output.at(-1).reason.kind, 'stop', JSON.stringify(output.at(-1)));
    assert.match(seen.at(-1).headers['user-agent'], /deepseek.harness/i);
    assert.ok(Object.keys(seen.at(-1).headers).some(k => k.startsWith('x-stainless-')));
  });
  pluginFiber = await ctx.plugin(plugin, { enabled: true, providers: ['aaa', 'xingchiap'] });
  await test('both selected routes remove late SDK attribution with identical model input', async () => {
    const baseline = seen[0].body;
    for (const provider of ['aaa', 'xingchiap']) {
      const input = request(provider), snapshot = JSON.stringify(input);
      const output = await collect(ctx.llm.stream(input));
      assert.equal(output.at(-1).reason.kind, 'stop', JSON.stringify(output.at(-1)));
      const wire = seen.at(-1);
      assert.equal(wire.headers.originator, 'codex_cli_rs');
      assert.equal(wire.headers['user-agent'], plugin.CODEX_USER_AGENT);
      assert.equal(wire.headers.authorization, 'Bearer local-fake');
      assert.equal(Object.keys(wire.headers).some(k => /^x-(stainless|dsh|deepseek-harness)-/.test(k)), false);
      assert.equal(wire.headers['http-referer'], undefined); assert.equal(wire.headers['x-title'], undefined);
      assert.deepEqual(wire.body, baseline, 'all system/user/tool inputs and parameters survive byte-equivalent JSON');
      assert.equal(JSON.stringify(input), snapshot);
    }
  });
  await test('unselected route retains baseline headers under concurrent requests', async () => {
    const start = seen.length;
    await Promise.all(['aaa','other','xingchiap','other'].map(p => collect(ctx.llm.stream(request(p)))));
    const batch = seen.slice(start);
    assert.equal(batch.filter(w => w.headers.originator === 'codex_cli_rs').length, 2);
    assert.equal(batch.filter(w => /deepseek.harness/i.test(w.headers['user-agent'])).length, 2);
  });
  await test('session relay composes with sanitizer without losing affinity or tool pairs', async () => {
    relay = createRelay({ llm: ctx.llm, budget, supports: options => options.provider === 'aaa' });
    const offStream = ctx.on('llm/stream', relay.middleware);
    const offHeaders = ctx.on('llm-pi-ai/request-headers', relay.headers);
    try {
      const output = await collect(ctx.llm.stream(request()));
      assert.equal(output.at(-1).reason.kind, 'stop');
      const wire = seen.at(-1), alias = '00000000-0000-4000-8000-000000000001';
      assert.equal(wire.headers['session_id'], alias);
      assert.equal(wire.headers['x-client-request-id'], alias);
      assert.equal(wire.body.prompt_cache_key, alias);
      assert.equal(wire.headers['user-agent'], plugin.CODEX_USER_AGENT);
      assert.ok(JSON.stringify(wire.body).includes('DSH tool result must stay.'));
    } finally { offStream(); offHeaders(); }
  });
  await test('one HTTP 500 stays one adapter attempt; no added retry, successful calls still stream', async () => {
    const start = seen.length; status = 500;
    const output = await collect(ctx.llm.stream(request()));
    assert.equal(output.at(-1).reason.kind, 'error');
    assert.equal(seen.length - start, 1);
    status = 200;
  });
  await test('pre-cancellation sends no request', async () => {
    const start = seen.length, control = new AbortController(); control.abort();
    try { await collect(ctx.llm.stream({ ...request(), signal: control.signal })); } catch {}
    assert.equal(seen.length, start);
  });
  await test('disposing plugin restores original final headers', async () => {
    await pluginFiber.dispose();
    const output = await collect(ctx.llm.stream(request()));
    assert.equal(output.at(-1).reason.kind, 'stop');
    assert.match(seen.at(-1).headers['user-agent'], /deepseek.harness/i);
  });
  console.log('Wire validation completed. No real provider endpoint or credential used.');
} finally {
  status = 200;
  await relay?.drain(); await budget.close(); await ctx.fiber.dispose();
  globalThis.fetch = originalFetch;
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
