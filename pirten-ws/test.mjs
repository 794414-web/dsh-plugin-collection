// Run with this DSH Desktop's ELECTRON_RUN_AS_NODE runtime. No external HTTP or API keys.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { install, desktopRuntime } from './index.js'
import { BASE, MODEL, desktopDial } from './transport.js'

const load = createRequire(join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'))
const WS = load('ws')
const { Config } = load('@deepseek-ai/dsh-llm-pi-ai')
const lib = desktopRuntime()
const profile = Config({ providers: { q: { api: 'openai-responses', apiKeyEnv: 'Q_API_KEY', baseURL: BASE,
  models: [{ id: MODEL, name: 'GPT-6.3 Astra' }] } } }).providers.get().q
const server = new WS.Server({ host: '127.0.0.1', port: 0, verifyClient: (_info, done) => {
  if (action === 'http-fail') return done(false, 426, 'Upgrade required')
  done(true)
} })
await once(server, 'listening')
const localURL = `ws://127.0.0.1:${server.address().port}`
const received = []
let created = 0, fallback = 0, method, outer, dispose, status, action, credential = 'fixture-a', controller
const fakeCtx = {
  effect: fn => { dispose = fn() }, on: (name, fn, opt) => { assert.equal(name, 'llm/stream'); if (opt?.prepend) outer = fn; else method = fn },
  inject: (_, fn) => fn({ tools: { register: def => { status = def.execute } } }),
  llm: { listConfigurableProviders: () => [{ provider: 'q', settingsNs: 'llm-pi-ai', settingsPath: ['providers','q'] }] },
  settings: { describe: () => [{ ns: 'llm-pi-ai', value: { providers: { q: profile } } }] },
  credentials: { resolve: async ref => { assert.equal(ref, 'Q_API_KEY'); return { value: credential } } },
  waterfall: (name, req, headers, next) => { assert.equal(name,'llm-pi-ai/request-headers'); return next() },
}
const dial = headers => {
  if (action === 'handshake-fail') throw Error('Unreachable')
  assert.equal(headers.authorization, 'Bearer ' + credential)
  assert.equal(headers['openai-beta'], 'responses_websockets=2026-02-06')
  created++
  return new WS(localURL, { headers })
}
const report = async id => JSON.parse(await status({}, { agent: { id } }))
server.on('connection', socket => {
  socket.on('error', () => {})
  socket.on('message', raw => {
    const message = JSON.parse(raw.toString())
    received.push(message)
    const id = 'resp_' + received.length
    const send = (type, extra) => socket.send(JSON.stringify({ type, ...extra }))
    if (action === 'reject') return send('error', { error: { code: 'unsupported_event' } })
    if (action === 'before-ack') return socket.terminate()
    if (action === 'malformed') return socket.send('invalid')
    send('response.created', { response: { id, status: 'in_progress', output: [] } })
    if (action === 'abort') return controller.abort()
    if (action === 'late-reject') return send('error', { error: { code: 'unsupported_event' } })
    const text = { type: 'output_text', text: '你好', annotations: [] }
    let item = { id: 'msg_'+id, type: 'message', role: 'assistant', status: 'in_progress', content: [] }
    if (action === 'tool') item = { id: 'fc_001', type: 'function_call', call_id: 'call_001', name: 'demo', arguments: '' }
    send('response.output_item.added', { output_index: 0, item })
    if (action === 'tool') {
      item.arguments = '{"a":1}'
      send('response.function_call_arguments.delta', { output_index: 0, item_id: item.id, delta: item.arguments })
    } else {
      send('response.content_part.added', { output_index: 0, content_index: 0, part: { ...text, text: '' } })
      send('response.output_text.delta', { output_index: 0, content_index: 0, delta: text.text, item_id: item.id })
      item.content = [text]
    }
    if (action === 'drop') return socket.close()
    item.status = 'completed'
    send('response.output_item.done', { output_index: 0, item })
    send('response.completed', { response: { id, status: 'completed', output: [item], usage: { input_tokens: 20, output_tokens: 2, total_tokens: 22 } } })
  })
})
function request(sessionId, extra = {}) {
  return { provider: 'q', model: MODEL, sessionId, messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }],
    tools: [{name:'demo',description:'demo',parameters:{type:'object',properties:{a:{type:'number'}}}}], ...extra }
}
async function run(id, extra = {}) {
  const chunks = []
  const opts = request(id, extra)
  const forwarded = opts.sessionId ? { ...opts, sessionId:'wire-'+opts.sessionId } : opts
  const original = async function* () { fallback++; yield { type:'native' } }
  for await (const c of outer(opts, () => outer(forwarded, () => method(forwarded, original)))) chunks.push(c)
  return chunks
}
try {
  // A loopback-only CONNECT proxy rejects at the tunnel boundary. No data goes upstream.
  const proxy = createServer()
  let requested, auth
  proxy.on('connect', (req, socket) => {
    requested = req.url; auth = req.headers.authorization
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
  })
  proxy.listen(0,'127.0.0.1')
  await once(proxy, 'listening')
  try {
    const target = desktopDial({ WebSocket: WS, HttpsProxyAgent: load('https-proxy-agent').HttpsProxyAgent,
      proxyRouteFor: () => ({ proxied: true, proxy: 'http://127.0.0.1:' + proxy.address().port }) })({ authorization:'Bearer fixture' })
    target.on('error', () => {})
    await new Promise(resolve => target.once('close', resolve))
    assert.equal(requested,'free.pirten.com:443'); assert.equal(auth,undefined)
    assert.equal(target.url,'wss://free.pirten.com/v1/responses')
  } finally { await new Promise(resolve => proxy.close(resolve)) }
  install(fakeCtx, { ...lib, dial })
  const a = await run('A')
  console.log('Initial delivery', a.map(c => c.type), await report('A'))
  assert.equal(a.at(-1).reason.kind, 'stop'); assert.equal(a.find(c=>c.type==='text-delta').text,'你好')
  assert.equal(a.at(-1).replayState.response.provider, 'q')
  assert.equal(a.find(c=>c.type==='usage').usage.outputTokens,2)
  assert.equal(received[0].type,'response.create'); assert.equal(received[0].store,false); assert.equal(received[0].stream,true)
  assert.equal(received[0].tools[0].name,'demo'); assert.equal(received[0].model, MODEL)
  assert.ok(!JSON.stringify(received[0]).includes('fixture-a'))
  action = 'tool'
  const b = await run('A')
  assert.equal(b.at(-1).reason.kind,'tool-calls'); assert.equal(b.find(c=>c.type==='block-end').block.arguments,'{"a":1}')
  assert.equal(created,1); assert.equal((await report('A')).reused,1)
  action = 'ok'
  await run('B'); assert.equal(created,2)
  credential = 'fixture-b'; await run('A'); assert.equal(created,3)
  const both = await Promise.all([run('C'),run('C')]); assert.equal(created,5)
  assert.ok(both.every(cs=>cs.at(-1).reason.kind==='stop'))
  console.log('PASS: native SDK, payload, replay, text, usage, tools, socket reuse, session/credential/concurrency isolation')
  for (const extra of [{provider:'other'}, {model:'other'}, {sessionId:undefined}]) assert.equal((await run('guard', extra))[0].type,'native')
  const describe = fakeCtx.settings.describe
  fakeCtx.settings.describe = () => [{ ns: 'llm-pi-ai', value: { providers: { q: { ...profile, baseURL:'https://different.invalid/v1' } } } }]
  await run('url'); fakeCtx.settings.describe = describe
  assert.equal(fallback,4); assert.equal(created,5)
  action = 'handshake-fail'; await run('D'); assert.equal(fallback,5)
  action = 'ok'; await run('D'); assert.equal(fallback,6); assert.equal(created,5)
  action = 'reject'; await run('E'); assert.equal(fallback,7)
  console.log('PASS: proxy policy, target guard, handshake failure, cooldown and explicit refusal')
  for (action of ['drop','before-ack','late-reject','malformed']) {
    const fail = await run('failure:'+action)
    assert.equal(fail.at(-1).reason.failure.code,'PIRTEN_DELIVERY_UNCERTAIN'); assert.equal(fallback,7)
  }
  action = 'abort'; controller = new AbortController()
  assert.equal((await run('F',{signal:controller.signal})).at(-1).reason.kind,'aborted'); assert.equal(fallback,7)
  assert.equal((await run('G',{signal:controller.signal})).at(-1).reason.kind,'aborted'); assert.equal(fallback,7)
  assert.ok((await status({}, { agent: { id:'not-observed' } })).startsWith('No q'))
  console.log('PASS: cancellation, interrupted and malformed data, no ambiguous retry, private status')
  action = 'http-fail'
  const count = received.length
  assert.deepEqual(await run('http-fail'), [{ type:'native' }]); assert.equal(fallback,8)
  assert.equal((await report('http-fail')).last, 'SSE · HTTP 426'); assert.equal(received.length,count)
  console.log('PASS: actual HTTP upgrade rejection, one fallback and zero WS submissions')
} finally {
  dispose?.()
  for (const socket of server.clients) socket.terminate()
  await new Promise(resolve => server.close(resolve))
}
