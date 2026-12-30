import { createRequire } from 'node:module'
import { join } from 'node:path'
import { BASE, MODEL, Pool, desktopDial } from './transport.js'

export const name = 'pirten-ws'
export const inject = ['llm', 'settings', 'credentials']
const API = 'openai-responses'
const REF = 'Q_API_KEY'

// Use the installed Desktop build's normal serializers, not a second SDK or a
// process-wide fetch patch. Version gated because the bundled SDK layout matters.
export function desktopRuntime() {
  const load = createRequire(join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'))
  const { PiAiAdapter } = load('@deepseek-ai/dsh-llm-pi-ai')
  const { projectToolUpdates, projectImagesForTextModel, contentHasFile, contentHasImage } = load('@deepseek-ai/dsh-llm')
  const { streamSimple } = load('./node_modules/@earendil-works/pi-ai/dist/api/openai-responses.js')
  const { proxyRouteFor } = load('@deepseek-ai/dsh-http-proxy')
  const { HttpsProxyAgent } = load('https-proxy-agent')
  const dial = desktopDial({ WebSocket: load('ws'), proxyRouteFor, HttpsProxyAgent })
  return { PiAiAdapter, streamSimple, projectToolUpdates, projectImagesForTextModel, contentHasFile, contentHasImage, dial }
}

function route(ctx) {
  const active = ctx.llm.listConfigurableProviders().find(item => item.provider === 'q')
  if (active?.settingsNs !== 'llm-pi-ai' || active.error || active.settingsPath.join('/') !== 'providers/q') return
  const form = ctx.settings.describe({ redactSecrets: true }).find(item => item.ns === active.settingsNs)
  const profile = form?.value?.providers?.q
  if (profile?.baseURL !== BASE || profile.api !== API || profile.apiKeyEnv !== REF || profile.transport === 'sse') return
  const entry = profile.models?.find(item => item.id === MODEL)
  // A different model, modalities, or new protocol features should go through DSH itself.
  if (!entry || entry.reasoningEfforts || profile.reasoning || Object.keys(profile.headers ?? {}).length) return
  const input = entry.input?.length ? entry.input : profile.defaultInput ?? ['text']
  const compat = { ...profile.compat, ...entry.compat }
  if (input.length !== 1 || input[0] !== 'text' || compat.supportsMidConvoSystemMessages ||
      compat.supportsAdditionalTools || compat.supportsToolSearch) return
  const model = {
    id: MODEL, name: entry.name ?? MODEL, api: API, provider: 'q', baseUrl: BASE,
    input, reasoning: false, compat, contextWindow: entry.contextWindow ?? profile.defaultContextWindow ?? 1000000,
    maxTokens: entry.maxTokens ?? profile.defaultMaxTokens ?? 128000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
  return { model, profile }
}

function localStream(ctx, lib, pool, call, options, { model, profile }) {
  // Reuse DSH's actual PiAiAdapter for transcript conversion, token accounting,
  // tool streaming and replay. Only this one provider instance gets a custom fetch.
  const piProvider = {
    id: 'q', name: 'q', baseUrl: BASE, getModels: () => [model],
    auth: { apiKey: { name: 'q', resolve: async ({ credential }) => {
      if (!credential?.key) throw new Error('Missing Pirten credential')
      return { auth: { apiKey: credential.key }, source: 'q' }
    } } },
    streamSimple: (model, context, opt) => lib.streamSimple(model, context, {
      ...opt, fetch: (url, init) => pool.fetch(call, url, init, opt.signal),
    }),
  }
  const profiles = new Map([['q', {
    ...profile, provider: 'q', piProvider, streamIdleTimeoutMs: profile.streamIdleTimeoutMs ?? 300000,
    configuredMaxTokens: new Map(), modelErrors: new Map(),
  }]])
  const adapter = new lib.PiAiAdapter({
    profiles: () => profiles, auth: {},
    async resolveApiKey() {
      const value = (await ctx.credentials.resolve(REF))?.value?.trim()
      if (!value || !/^[\x21-\x7e]+$/.test(value)) throw new Error('Missing Pirten credential')
      return value
    },
    prepareHeaders: (request, headers) => ctx.waterfall('llm-pi-ai/request-headers', request, headers, () => headers),
  })
  let messages = options.messages
  if (messages.some(m => lib.contentHasImage(m.content))) messages = lib.projectImagesForTextModel(messages)
  const projected = lib.projectToolUpdates(messages, options.tools, undefined, options.toolHistory)
  return adapter.stream({ ...options, messages: projected.messages, tools: projected.tools ?? options.tools })
}

function stopped(cancelled) {
  const failure = cancelled
    ? { code: 'ABORTED', message: 'Request cancelled' }
    : { code: 'PIRTEN_DELIVERY_UNCERTAIN', message: 'Pirten WebSocket interrupted after submission. Not replayed. The next request will use SSE.' }
  return { type: 'finish', reason: { kind: cancelled ? 'aborted' : 'error', failure } }
}

export function install(ctx, lib) {
  const pool = new Pool(lib.dial)
  const stats = new Map()
  const localSessions = new WeakMap()
  let disposed = false
  ctx.effect(() => () => { disposed = true; pool.close(); stats.clear() })

  function counters(id) {
    const item = stats.get(id) ?? { websocket: 0, reused: 0, sse: 0, interrupted: 0, last: 'none', cooldown: 0 }
    stats.delete(id)
    stats.set(id, item)
    if (stats.size > 128) stats.delete(stats.keys().next().value)
    return item
  }

  async function* attempt(options, next) {
    const state = counters(localSessions.get(options.messages) ?? options.sessionId)
    const call = { session: options.sessionId, reason: 'configuration' }
    let output = false
    try {
      if (state.cooldown > Date.now()) call.reason = state.cause
      else if (options.stop || options.reasoningEffort || options.messages.some(m => lib.contentHasFile(m.content) ||
        (m.role === 'assistant' && m.source?.provider !== 'q' && m.source?.replayState !== undefined))) {
        call.reason = 'native projection'
      } else {
        const target = route(ctx)
        if (target && !disposed && !options.signal?.aborted) {
          call.reason = 'adapter'
          const stream = localStream(ctx, lib, pool, call, options, target)
          for await (const chunk of stream) {
            // Failed connection attempts can emit zero usage followed by a failure.
            // Suppress both; only the original SSE call should be observable.
            if (!call.sent || call.rejected) break
            if (chunk.type === 'finish') {
              if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted' || !call.terminal) {
                call.failure = chunk.reason.failure?.code
                break
              }
              state.websocket++
              if (call.reused) state.reused++
              state.last = call.reused ? 'WebSocket · reused' : 'WebSocket · new'
              state.cooldown = 0
              yield chunk
              return
            }
            output = true
            yield chunk
          }
        }
      }
    } catch (error) {
      if (['INVALID_TOOL_ARGUMENTS', 'TIMEOUT', 'ABORTED'].includes(error?.code)) call.failure = error.code
      // Never print provider error bodies, authorization headers or request contents.
    }
    if (options.signal?.aborted || disposed) {
      state.last = 'cancelled'
      yield stopped(true)
      return
    }
    if (output || (call.sent && !call.rejected)) {
      state.interrupted++
      state.last = 'WebSocket · interrupted'
      state.cause = [call.reason, call.accepted ? 'ack' : 'no ack', call.terminal ? 'terminal' : '', call.failure].filter(Boolean).join(' · ')
      state.lastIssue = state.cause
      state.cooldown = Date.now() + 120000
      yield stopped(false)
      return
    }
    if (call.reason !== 'configuration' && call.reason !== 'native projection' && state.cooldown <= Date.now()) {
      state.cause = call.reason
      state.cooldown = Date.now() + 90000
    }
    state.sse++
    state.last = 'SSE · ' + call.reason
    yield* next()
  }

  // The installed session-relay can give the same transcript a new upstream
  // session id. Account to the original viewer, but pool by the *wire* session.
  ctx.on('llm/stream', (options, next) => {
    if (options.provider !== 'q' || options.model !== MODEL || !options.sessionId || localSessions.has(options.messages)) return next()
    return (async function* () {
      localSessions.set(options.messages, options.sessionId)
      try { yield* next() } finally { localSessions.delete(options.messages) }
    })()
  }, { prepend: true })
  ctx.on('llm/stream', (options, next) => {
    if (disposed || options.provider !== 'q' || options.model !== MODEL || !options.sessionId) return next()
    return attempt(options, next)
  })
  ctx.inject(['tools'], child => {
    child.tools.register({
      name: 'pirten_ws_status', description: 'Show this session’s Pirten WebSocket completions, reuse and SSE fallbacks.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      isConcurrencySafe: () => true,
      async execute(_, exec) {
        const item = stats.get(exec.agent?.id)
        if (!item) return 'No q / GPT-6.3 Astra requests observed for this session since plugin activation.'
        const { cooldown, cause, ...counts } = item
        return JSON.stringify({ ...counts, retryAfterSeconds: Math.max(0, Math.ceil((cooldown - Date.now()) / 1000)) })
      },
    })
  })
}

export function apply(ctx) { install(ctx, desktopRuntime()) }
