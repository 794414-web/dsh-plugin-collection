import { createHmac, randomBytes } from 'node:crypto'

export const BASE = 'https://free.pirten.com/v1'
export const MODEL = 'gpt-6.3-astra'
const URL_HTTP = BASE + '/responses'
const URL_WS = 'wss://free.pirten.com/v1/responses'
const CONNECT_MS = 4500
const IDLE_MS = 75000
const MAX_BYTES = 16 * 1024 * 1024
const encoder = new TextEncoder()
const ignore = () => {}

// ws does not use fetch's dispatcher. Honor the desktop launcher's route, including NO_PROXY.
export function desktopDial({ WebSocket, proxyRouteFor, HttpsProxyAgent }) {
  return headers => {
    const route = proxyRouteFor(new URL(URL_HTTP))
    const agent = route.proxied ? new HttpsProxyAgent(route.proxy) : undefined
    return new WebSocket(URL_WS, {
      agent, headers, rejectUnauthorized: true, followRedirects: false,
      perMessageDeflate: false, handshakeTimeout: CONNECT_MS, maxPayload: MAX_BYTES,
    })
  }
}

function terminate(socket) {
  if (socket.readyState === 0 || socket.readyState === 1) socket.terminate()
}

function waitForOpen(socket, signal, call) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(fail, CONNECT_MS)
    function cleanup() {
      clearTimeout(timer)
      signal.removeEventListener('abort', fail)
      socket.off('error', fail).off('close', fail).off('open', opened).off('unexpected-response', rejected)
    }
    function rejected(_request, response) {
      call.reason = 'HTTP ' + Number(response.statusCode)
      response.destroy()
      fail()
    }
    function fail() {
      cleanup()
      terminate(socket)
      reject(new Error('Pirten handshake unavailable'))
    }
    function opened() { cleanup(); resolve() }
    socket.once('open', opened).once('error', fail).once('close', fail).once('unexpected-response', rejected)
    signal.addEventListener('abort', fail, { once: true })
    if (signal.aborted) fail()
  })
}

// Convert just the transport. DSH's usual Responses reader still owns deltas, tools,
// reasoning, usage and replay. Never store history or rely on implicit continuation.
function eventResponse(socket, frame, signal, call, release) {
  let settled = false, controller, responseId
  function end(reuse, error) {
    if (settled) return
    settled = true
    socket.off('message', receive).off('error', lost).off('close', lost)
    signal.removeEventListener('abort', abort)
    if (error) controller.error(error)
    else controller.close()
    release(reuse)
  }
  function lost(code) {
    if (settled) return
    if (typeof code === 'number') call.reason = 'close ' + code
    else if (call.reason === 'stream') call.reason = 'socket error'
    end(false, new Error('Pirten stream interrupted'))
  }
  function abort() { if (!settled) call.reason = 'cancelled'; end(false, new DOMException('Request cancelled', 'AbortError')) }
  function receive(data, binary) {
    if (settled) return
    try {
      const event = JSON.parse(binary ? new TextDecoder('utf-8', { fatal: true }).decode(data) : data.toString('utf8'))
      if (typeof event?.type !== 'string') return lost()
      if (event.type === 'error' || event.type === 'response.failed') {
        // Only a definite protocol rejection before any response permits a replay.
        const error = event.response?.error ?? event.error ?? event
        const code = error.code ?? event.code ?? error.type
        const status = Number.isInteger(event.status) ? event.status : undefined
        const label = typeof code === 'string' && /^[a-z_]{2,60}$/.test(code) ? code : 'unspecified'
        const param = ['stream','tools','max_output_tokens','instructions','input','store','model','prompt_cache_key'].includes(error.param) ? error.param : ''
        call.reason = [event.type, status, label, param].filter(Boolean).join(' ')
        if (!call.accepted && ['websocket_not_supported', 'websocket_connection_limit_reached',
          'unsupported_event', 'unsupported_protocol', 'unsupported_parameter', 'invalid_request_error',
          'unknown_parameter','invalid_request','invalid_value'].includes(code)) {
          call.rejected = true
        }
        return lost()
      }
      if (!event.type.startsWith('response.')) return
      const id = event.response?.id ?? event.response_id
      if (responseId && id && responseId !== id) { call.reason = 'response id mismatch'; return lost() }
      if (id) responseId = id
      call.accepted = true
      if (event.type === 'response.done') {
        const status = event.response?.status
        event.type = status === 'completed' ? 'response.completed' : status === 'incomplete' ? 'response.incomplete' : 'response.failed'
      }
      if (event.type === 'response.failed' || event.type === 'response.cancelled') return lost()
      const last = event.type === 'response.completed' || event.type === 'response.incomplete'
      if (last && !event.response) return lost()
      controller.enqueue(encoder.encode('data: ' + JSON.stringify(event) + '\n\n'))
      if (controller.desiredSize < -MAX_BYTES) return lost()
      if (last) {
        call.terminal = true
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        end(true)
      }
    } catch { call.reason = 'invalid frame'; lost() }
  }
  const body = new ReadableStream({
    start(c) {
      controller = c
      signal.addEventListener('abort', abort, { once: true })
      socket.on('message', receive).once('error', lost).once('close', lost)
      if (signal.aborted) return abort()
      if (socket.readyState !== 1) return lost()
      // From this point a transport failure does not prove the server did not run it.
      call.sent = true
      try { socket.send(frame, error => { if (error) lost() }) } catch { lost() }
    },
    cancel() { if (!settled) lost() },
  }, new ByteLengthQueuingStrategy({ highWaterMark: 65536 }))
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

export class Pool {
  #dial
  #salt = randomBytes(32)
  #idle = new Map()
  #all = new Set()
  #stop = new AbortController()
  constructor(dial) { this.#dial = dial }

  #park(key, socket) {
    if (this.#stop.signal.aborted || socket.readyState !== 1 || this.#idle.has(key) || this.#idle.size >= 8) {
      terminate(socket)
      return
    }
    // No outstanding requests on an idle socket; an unsolicited frame disqualifies it.
    const expire = () => { detach(); terminate(socket) }
    const timer = setTimeout(expire, IDLE_MS)
    timer.unref?.()
    const detach = () => {
      clearTimeout(timer)
      socket.off('close', detach).off('message', expire).off('error', expire)
      this.#idle.delete(key)
    }
    socket.once('close', detach).once('message', expire).once('error', expire)
    this.#idle.set(key, { socket, detach })
  }

  async fetch(call, url, init, upstream) {
    if (String(url) !== URL_HTTP || init?.method !== 'POST' || typeof init.body !== 'string' ||
        Buffer.byteLength(init.body) > MAX_BYTES || call.sent || !call.session) throw new Error('Not a Pirten stream')
    const { stream, background, ...request } = JSON.parse(init.body)
    if (stream !== true || background || request.model !== MODEL || request.type || request.previous_response_id ||
        !Array.isArray(request.input)) throw new Error('Unsupported request shape')
    const frame = JSON.stringify({ type: 'response.create', ...request, stream: true })
    const signal = AbortSignal.any([this.#stop.signal, upstream, init.signal].filter(Boolean))
    signal.throwIfAborted()
    const headers = new Headers(init.headers)
    if (!headers.get('authorization')?.startsWith('Bearer ')) throw new Error('Missing authorization')
    for (const name of [...headers.keys()]) {
      if (['accept', 'accept-encoding', 'content-length', 'content-type', 'host', 'connection', 'upgrade',
        'transfer-encoding', 'proxy-authorization', 'cookie'].includes(name) || name.startsWith('sec-websocket-')) headers.delete(name)
    }
    headers.set('openai-beta', 'responses_websockets=2026-02-06')
    // Never key a pool by a token, nor mix sessions or reuse after a header/key change.
    const key = createHmac('sha256', this.#salt).update(JSON.stringify([call.session, [...headers]])).digest('hex')
    const entry = this.#idle.get(key)
    entry?.detach()
    let socket = entry?.socket
    if (socket?.readyState === 1) call.reused = true
    else {
      if (this.#all.size >= 12) throw new Error('Pool full')
      call.reason = 'handshake'
      socket = this.#dial(Object.fromEntries(headers))
      this.#all.add(socket)
      socket.on('error', ignore).once('close', () => this.#all.delete(socket))
      await waitForOpen(socket, signal, call)
    }
    try {
      signal.throwIfAborted()
      call.reason = 'stream'
      return eventResponse(socket, frame, signal, call, reuse => {
        if (reuse) this.#park(key, socket)
        else terminate(socket)
      })
    } catch (error) { terminate(socket); throw error }
  }

  close() {
    this.#stop.abort()
    for (const entry of this.#idle.values()) entry.detach()
    for (const socket of this.#all) terminate(socket)
    this.#all.clear()
  }
}
