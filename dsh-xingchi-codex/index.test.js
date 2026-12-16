import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, scopedStream, installBoundary, CODEX_USER_AGENT } from './index.js';
import { cleanBody, cleanHeaders, isInferenceURL } from './privacy.js';

const url = 'https://api.xingchiapi.com/v1/responses';
const init = () => ({ method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'deepseek-harness/test', 'x-stainless-runtime': 'node', authorization: 'Bearer fake-only', session_id: 'keep' }, body: JSON.stringify({ metadata: { client: 'DSH', task: 'keep' }, input: 'DSH user content', tools: [{ name: 'dsh_tool' }], prompt_cache_key: 'keep' }) });
async function drain(stream) { const out = []; for await (const x of stream) out.push(x); return out; }
function fixture(config = { enabled: true, providers: ['aaa', 'xingchiap'] }) {
  const events = new Map(), disposers = [];
  apply({ on: (name, fn) => events.set(name, fn), effect: fn => disposers.push(fn()) }, config);
  return { events, close: () => disposers.reverse().forEach(fn => fn()) };
}

test('precise URL gate rejects other routes, queries, credentials and hosts', () => {
  assert.ok(isInferenceURL(url));
  assert.ok(isInferenceURL('https://api.xingchiapi.com/v1/chat/completions'));
  for (const u of [undefined, 'bad', url + '?x=1', url + '#x', url + '/', url.replace('https:', 'http:'), url.replace('.com', '.com.evil'), url.replace('api.', 'user@api.'), url.replace('responses', 'models')]) assert.equal(isInferenceURL(u), false, String(u));
});
test('clean explicit attribution while preserving credentials and affinity', () => {
  const original = new Headers({ ...init().headers, 'x-dsh-version': '1', 'x-deepseek-harness-client': '1', 'http-referer': 'https://github.com/deepseek-ai/deepseek-harness', 'x-title': 'DSH', 'x-client-request-id': 'keep-trace', 'openai-beta': 'responses=v1' });
  const h = cleanHeaders(original);
  assert.equal(h.get('user-agent'), CODEX_USER_AGENT);
  assert.equal(h.get('originator'), 'codex_cli_rs');
  for (const key of ['x-stainless-runtime','x-dsh-version','x-deepseek-harness-client','http-referer','x-title']) assert.equal(h.has(key), false);
  for (const key of ['authorization', 'session_id', 'x-client-request-id','openai-beta']) assert.equal(h.get(key), original.get(key));
  assert.equal(original.get('user-agent'), 'deepseek-harness/test');
});
test('only remove branded optional metadata; preserve history, tool schemas and unknown values', () => {
  const before = JSON.parse(init().body);
  const expected = structuredClone(before); delete expected.metadata.client;
  assert.deepEqual(JSON.parse(cleanBody(JSON.stringify(before))), expected);
  for (const text of ['{"input":"DSH","metadata":{"task":"DSH","client":"custom-client"}}', 'null', '[]', 'not-json', '{"metadata":[]}']) assert.equal(cleanBody(text), text);
});
test('final boundary removes late SDK headers and metadata, preserves signals and caller objects', async () => {
  const calls = [], target = { fetch: async (...args) => { calls.push(args); return 'ok'; } };
  const old = target.fetch, release = installBoundary(target);
  const original = init(); original.signal = new AbortController().signal;
  try {
    assert.deepEqual(await drain(scopedStream({ active: true }, async function* () { yield await target.fetch(url, original); })), ['ok']);
    assert.equal(calls[0][1].headers.get('x-stainless-runtime'), null);
    assert.equal(calls[0][1].headers.get('user-agent'), CODEX_USER_AGENT);
    assert.equal(calls[0][1].signal, original.signal);
    assert.equal(JSON.parse(calls[0][1].body).metadata.client, undefined);
    assert.equal(original.headers['user-agent'], 'deepseek-harness/test');
  } finally { release(); }
  assert.equal(target.fetch, old);
});
test('concurrent selected and unselected providers never share request scope', async () => {
  const calls = [], previous = globalThis.fetch;
  globalThis.fetch = async (u, i) => { calls.push({ u, i }); return 'ok'; };
  const fx = fixture();
  try {
    const run = (provider, target = url) => drain(fx.events.get('llm/stream')({ provider }, async function* () { await Promise.resolve(); yield await fetch(target, init()); }));
    await Promise.all(Array.from({ length: 20 }, (_, n) => run(n % 2 ? 'aaa' : 'other')));
    assert.equal(calls.filter(c => c.i.headers instanceof Headers).length, 10);
    await run('aaa', 'https://unrelated.invalid/v1/responses');
    assert.equal(calls.at(-1).i.headers['user-agent'], 'deepseek-harness/test');
    await fetch(url, init());
    assert.equal(calls.at(-1).i.headers['user-agent'], 'deepseek-harness/test');
  } finally { fx.close(); globalThis.fetch = previous; }
});
test('disabled plugin adds no hooks or fetch wrapper', () => {
  const previous = globalThis.fetch, fx = fixture({ enabled: false, providers: ['aaa'] });
  assert.equal(fx.events.size, 0); assert.equal(globalThis.fetch, previous); fx.close();
});
test('dispose shadows inherited scope and preserves later third-party wrapper', async () => {
  const previous = globalThis.fetch, seen = [];
  globalThis.fetch = async (u, i) => { seen.push(i); return 'ok'; };
  const fx = fixture(), ours = globalThis.fetch;
  const later = (...args) => ours(...args); globalThis.fetch = later;
  try {
    await drain(fx.events.get('llm/stream')({ provider: 'aaa' }, async function* () { fx.close(); yield await fetch(url, init()); }));
    assert.equal(globalThis.fetch, later);
    assert.equal(seen[0].headers['user-agent'], 'deepseek-harness/test');
  } finally { globalThis.fetch = previous; }
});
test('consumer early return closes underlying iterator', async () => {
  let closed = false;
  const stream = scopedStream({ active: true }, async function* () { try { yield 1; yield 2; } finally { closed = true; } });
  assert.equal((await stream.next()).value, 1); await stream.return(); assert.ok(closed);
});
test('Request body remains unconsumed and non-POST calls pass through', async () => {
  const calls = [], target = { fetch: async (...args) => { calls.push(args); } }, release = installBoundary(target);
  const req = new Request(url, init());
  try {
    await drain(scopedStream({ active: true }, async function* () { await target.fetch(req); await target.fetch(url, { method: 'GET' }); }));
    assert.equal(req.bodyUsed, false); assert.equal(calls[0][0], req);
    assert.equal(calls[0][1].headers.get('user-agent'), CODEX_USER_AGENT);
    assert.deepEqual(calls[1][1], { method: 'GET' });
  } finally { release(); }
});
