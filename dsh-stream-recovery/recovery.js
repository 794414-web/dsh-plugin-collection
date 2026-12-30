import { randomUUID } from 'node:crypto'

const retryDelayMs = 2000
const maxWaitMs = 300000
const compactRetryLimit = 3
const compactMaxWaitMs = 30000
const compactionOwner = Symbol.for('@local/dsh-session-relay/compaction-owner/v1')
const transient = new Set(['timeout','transport','stream','temporary','concurrency'])
const defaults = { enabled:true, maxRetries:3, autoResume:true, resumeSeconds:30, fallbackModel:'' }
export function validate(input) {
  // Only the old timing knobs are obsolete. The chat cap is still binding.
  const {spacingSeconds,delaysSeconds,...current} = input ?? {}
  const settings = {...defaults, ...current}
  const {enabled,maxRetries,autoResume,resumeSeconds,fallbackModel} = settings
  const inRange = (n,min,max) => Number.isInteger(n) && n>=min && n<=max
  if (Object.keys(settings).some(k=>!Object.hasOwn(defaults,k)) || typeof enabled!=='boolean' || typeof autoResume!=='boolean' ||
      !inRange(maxRetries,0,10) || !inRange(resumeSeconds,10,300) ||
      typeof fallbackModel!=='string' || !/^(?:[\w][\w.:-]{0,127})?$/.test(fallbackModel) || /^(sk-|ghp_|github_pat_)/i.test(fallbackModel)) throw Error('Invalid recovery settings')
  return settings
}

const needsHistoryRecovery = /context[_ -](?:window|length)|image[_ -]offload[_ -]required|too many input tokens|prompt (?:is )?too long|上下文.{0,6}(?:过长|超限)|不支持上下文压缩/i
const turnLimit = /session[_ -]turn[_ -]limit/i
const modelMissing = /model[_ -].{0,64}(?:not[_ -](?:found|supported)|does not exist)|model_unsupported|unknown_model/i
const auth = /\bauth(?:\b|_)|unauthoriz|forbidden|authenticat|invalid[_ -]?api[_ -]?key|(?:missing|invalid)[_ -]credential|account_(?:sign_in_required|token_invalid)|permission[_ -]denied|鉴权|密钥/i
const quota = /insufficient|quota|balance|payment[_ -]required|billing[_ -]hard[_ -]limit|余额|欠费|额度/i
const rejected = /unsupported[_ -]content|cyber[_ -]policy|content[_ -](?:filter|refused)|cancelled|canceled|\baborted\b|主动停止/i
const transientCodes = new Map([
  ['RATE_LIMIT','concurrency'], ['GATEWAY_CONCURRENCY_LIMIT','concurrency'],
  ['TIMEOUT','timeout'], ['ETIMEDOUT','timeout'],
  ['TRANSPORT','transport'], ['UND_ERR_SOCKET','transport'], ['ECONNRESET','transport'], ['EAI_AGAIN','transport'],
  ['EMPTY_RESPONSE','stream'], ['STREAM_CLOSED','stream'], ['UPSTREAM_HTTP2_STREAM_ERROR','stream'], ['UPSTREAM_STREAM_READ_ERROR','stream'],
  ['SERVER','temporary'], ['UPSTREAM_ERROR','temporary'], ['UPSTREAM_UNAVAILABLE','temporary']
])
const httpCategories = new Map([[408,'timeout'],[429,'concurrency'],[500,'temporary'],[502,'temporary'],[503,'temporary'],[504,'temporary']])

export function classify(failure, waitLimit = maxWaitMs) {
  const {code='',message='',status,providerRetryAfterMs=0,offloadImages} = failure ?? {}
  const text = `${code} ${message}`
  // A gateway can wrap a non-replayable failure in a 5xx or a socket error.
  // Never let the transient hint override a stronger safety signal.
  if (/delivery[_ -]uncertain|投递状态不确定/i.test(text)) return 'uncertain'
  if (offloadImages || needsHistoryRecovery.test(text) || turnLimit.test(text) || auth.test(text) || quota.test(text) || rejected.test(text)) return 'permanent'
  if (!Number.isFinite(providerRetryAfterMs) || providerRetryAfterMs<0 || providerRetryAfterMs>waitLimit) return 'backoff'
  if (modelMissing.test(text)) return status===404 ? 'model' : 'permanent'
  if (/invalid[_ -](?:request|argument|input|parameter)/i.test(text) || (status>=400 && !httpCategories.has(status))) return 'permanent'
  const category=transientCodes.get(String(code).toUpperCase())
  if (category) return category
  // Accept a known HTTP adapter envelope, not an unfamiliar provider-specific
  // error with a misleading status or a lower-level socket error in its text.
  if (code && !/^(?:PI_AI_ERROR|HTTP_\d{3}|BAD_GATEWAY|UNAVAILABLE|SERVICE_UNAVAILABLE|GATEWAY_TIMEOUT|INTERNAL_SERVER_ERROR)$/i.test(code)) return 'unknown'
  if (httpCategories.has(status)) return httpCategories.get(status)
  if (/gateway_concurrency_limit|concurrency limit exceeded|并发超限/i.test(text)) return 'concurrency'
  if (/upstream_http2_stream_error|upstream_stream_read_error|upstream response stream was interrupted|upstream HTTP\/2 stream failed|上游响应在完成前中断|stream ended before a terminal response event/i.test(text)) return 'stream'
  if (/stream idle timeout|\bETIMEDOUT\b/i.test(text)) return 'timeout'
  if (/\b(?:UND_ERR_SOCKET|ECONNRESET|EAI_AGAIN)\b/i.test(text)) return 'transport'
  if (/\b(?:upstream_error|upstream_unavailable|service temporarily unavailable)\b/i.test(text)) return 'temporary'
  return 'unknown'
}

// Classify the request, not the whole turn. Only fixed categories and numeric
// HTTP statuses can enter recovery history; never expose a provider's payload.
function compactCategory(failure) {
  const {status,code='',message=''}=failure
  const text=`${code} ${message}`
  const category=classify(failure,compactMaxWaitMs)
  if (category==='uncertain') return category
  if (status===413 || /context[_ -](window|length)|too many input tokens|prompt (?:is )?too long|上下文.{0,6}(过长|超限)/i.test(text)) return 'context'
  if (status===401 || status===403 || auth.test(text)) return 'credentials'
  if (status===402 || quota.test(text)) return 'quota'
  if (/model[_ -].{0,64}(not[_ -](found|supported)|does not exist|unavailable)/i.test(text) && status!==503) return 'model'
  if (status>=400 && status<500 && status!==408 && status!==429) return 'invalid'
  return category
}

function summaryCategory(error) {
  if (/summary is not smaller/i.test(error)) return 'notSmaller'
  if (/no text summary content/i.test(error)) return 'emptySummary'
  return 'unknown'
}

// Only retry dispatches share this lane. Ordinary model calls are never intercepted.
export function createQueue(spacing) {
  const lanes = new Map()
  return function join(provider, ready, slot, signal) {
    if (signal.aborted) return Promise.resolve(false)
    let lane = lanes.get(provider)
    if (!lane) lanes.set(provider, lane={items:[],next:0})
    return new Promise(resolve=>{
      const item = {ready,slot,finish}
      function finish(ok) {
        signal.removeEventListener('abort',cancel)
        lane.items.splice(lane.items.indexOf(item),1)
        if (ok) lane.next=Date.now()+spacing
        resolve(ok)
        plan()
      }
      function cancel(){ finish(false) }
      function plan(){
        clearTimeout(lane.timer)
        let at=lane.next
        for (const entry of lane.items) {
          entry.slot.until=Math.max(at,entry.ready)
          at=entry.slot.until+spacing
        }
        const first=lane.items[0]
        const delay=(first?.slot.until ?? lane.next)-Date.now()
        if (!first && delay<=0) { lanes.delete(provider); return }
        lane.timer=setTimeout(()=>{
          if (first && Date.now()>=first.slot.until) first.finish(true)
          else plan()
        },Math.max(1,delay))
        if (!first) lane.timer.unref()
      }
      signal.addEventListener('abort',cancel,{once:true})
      lane.items.push(item)
      lane.items.sort((a,b)=>a.ready-b.ready)
      plan()
    })
  }
}

const policyKey = 'local-stream-recovery/v3'

// HMR can install us in the middle of a request. Read only the open step on
// first use, never the conversation surface or an earlier turn's allowance.
function previousRetry(session,turn,step) {
  for (let i=session.seq-1; i>=0; i--) {
    const event=session.eventAt(i)
    if (!event || event.type==='step/start' || event.type==='turn/start' || event.type==='turn/end') return
    if (event.type==='llm/retry' && event.data.turn===turn && event.data.step===step) return event.data
  }
}

export function installRecovery(ctx,{settings,record,pending,cancelledTurns}) {
  const steps=new WeakMap(), active=new WeakMap(), lifetime=new AbortController()
  const compactionCalls=new WeakSet(), compactions=new Map()
  const retryTag=Symbol('stream-recovery-retry')
  // Backoffs belong to the plugin, not the workspace's agent handles. Keep
  // cancellation functions out of the public pending snapshot.
  const waits=new Map()
  ctx.on('workspace/session-stop',({sessionIds})=>{
    for (const [slot,cancel] of waits) if (sessionIds.includes(slot.sessionId)) cancel()
  })
  const waitForRetry=(signal,slot,delay)=>new Promise(resolve=>{
    if (signal.aborted) return resolve(false)
    const timer=setTimeout(()=>finish(true),delay)
    function finish(ready){
      clearTimeout(timer)
      waits.delete(slot)
      signal.removeEventListener('abort',cancel)
      resolve(ready)
    }
    function cancel(){finish(false)}
    waits.set(slot,cancel)
    signal.addEventListener('abort',cancel,{once:true})
  })
  ctx.effect(()=>()=>{lifetime.abort();compactions.clear()})
  ctx.on('llm/stream', (options,next)=>{
    if (options.purpose!=='compaction' || compactionCalls.has(options[retryTag]) || !settings().enabled) return next()
    return (async function*(){
      const signal=AbortSignal.any([lifetime.signal,...(options.signal ? [options.signal] : [])])
      signal.throwIfAborted()
      const sessionId=options[compactionOwner] ?? options.sessionId
      const transaction=compactions.get(sessionId) ?? {retry:0}
      transaction.signal=signal
      transaction.detail=undefined
      let stream=next()
      const retryId=randomUUID()
      for (;;) {
        signal.throwIfAborted()
        const chunks=[]
        let finish
        for await (const chunk of stream) {
          signal.throwIfAborted()
          chunks.push(chunk)
          if (chunk.type==='finish') finish=chunk
        }
        signal.throwIfAborted()
        if (finish?.reason.kind!=='error' || !settings().enabled) {
          transaction.cancelled=finish?.reason.kind==='aborted'
          if (finish?.reason.kind==='max-tokens') transaction.detail={category:'truncated'}
          yield* chunks
          return
        }
        const failure=finish.reason.failure
        const category=compactCategory(failure)
        const status=Number.isInteger(failure.status) && failure.status>=400 && failure.status<=599 ? failure.status : undefined
        if (!transient.has(category) || transaction.retry>=compactRetryLimit) {
          transaction.detail={category,status}
          // Preserve the native failure (including image offload hints). DSH
          // must never see partial text from an unsuccessful attempt.
          yield finish
          return
        }
        const delay=Math.max(retryDelayMs,Math.ceil(failure.providerRetryAfterMs??0))
        const slot={sessionId,kind:'compact-retry',category,status,until:Date.now()+delay,retry:++transaction.retry}
        pending.set(retryId,slot)
        record(slot)
        try {
          if (!await waitForRetry(signal,slot,delay)) {
            transaction.cancelled=true
            signal.throwIfAborted()
            throw new DOMException('Session stopped','AbortError')
          }
          signal.throwIfAborted()
        } finally { pending.delete(retryId) }
        // A forwarder may clone the request and rotate its upstream identity.
        // Keep the retry marker across shallow copies, never in wire JSON.
        const token={}
        const request={...options,signal,[retryTag]:token}
        if (sessionId!==undefined) request.sessionId=sessionId
        compactionCalls.add(token)
        stream=ctx.llm.stream(request)
      }
    })()
  })
  ctx.on('session/event',(session,e)=>{
    // Share the cap across native image-recovery passes. Wait for the actual
    // transaction end before announcing a failure: DSH may still recover it.
    if (e.type==='compaction/start' && settings().enabled) {
      compactions.set(session.id,{id:e.data.compactionId,retry:0})
      return
    }
    if (e.type==='compaction/end') {
      const transaction=compactions.get(session.id)
      if (!transaction || transaction.id!==e.data.compactionId) return
      compactions.delete(session.id)
      if (e.data.error && !transaction.signal?.aborted && !transaction.cancelled) {
        const detail=transaction.detail ?? {category:summaryCategory(e.data.error)}
        record({sessionId:session.id,compactionId:transaction.id,kind:'compact-failed',retry:transaction.retry,...detail})
      }
      return
    }
    if (e.type==='llm/retry' && e.data.policyKey!==policyKey) steps.delete(session)
    const entry=active.get(session)
    if (!entry || e.data?.turn!==entry.turn) return
    if ((e.type==='assistant/message' && !e.data.interrupted && e.data.step===entry.step) || e.type==='turn/end') {
      active.delete(session)
      const kind=e.type==='assistant/message'||e.data.reason?.kind==='completed'?'recovered':e.data.reason?.kind==='error'?'failed':'cancelled'
      record({...entry,kind})
    }
  })
  ctx.on('agent/request-finish', async (p,next)=>{
    const {agent,turn,step,reason,signal,retryPolicy}=p
    // DSH 0.4 dispatches successful attempts here as well. Preserve the
    // entire downstream decision, including a possible beforeResend callback.
    if (reason.kind!=='error' && reason.kind!=='aborted') return next()
    const config=settings()
    if (!config.enabled) return next()
    const {failure}=reason, {provider}=p.config
    if (reason.kind==='aborted' || signal.aborted || lifetime.signal.aborted || failure.code==='ABORTED') {
      // An adapter abort can still become turn/end(kind:error) with a transient code.
      cancelledTurns.set(agent.session,turn)
      return
    }
    const category=classify(failure)
    if (category==='uncertain' || category==='backoff') {
      active.delete(agent.session)
      record({sessionId:agent.id,kind:'stopped',category})
      return
    }
    const text=`${failure?.code} ${failure?.message}`
    // These owners may change the request itself. Never consume their signal,
    // even when HMR puts us before relay, compaction or image offload.
    if (failure?.offloadImages || needsHistoryRecovery.test(text)) return next()
    if (!transient.has(category)) {
      // Avoid forwarding permanent/unknown errors into a catch-all provider
      // policy (or e.g. a RATE_LIMIT that actually means exhausted credit).
      if (retryPolicy?.mode==='always' || retryPolicy?.retryableCodes?.includes(failure?.code)) return
      return next()
    }
    const {session,id:sessionId}=agent
    const {maxRetries}=config
    let state=steps.get(session)
    if (!state || state.turn!==turn || state.step!==step) {
      const previous=previousRetry(session,turn,step)
      // A different executor has already taken this step. No second budget.
      if (previous && previous.policyKey!==policyKey && previous.policyKey!=='local-stream-recovery/v2') return next()
      state={turn,step,count:previous?.retry??0,retryId:previous?.retryId??randomUUID()}
      steps.set(session,state)
    }
    if (pending.has(state.retryId)) return
    // We own this transient failure, including the terminal decision. Calling
    // next() here would start the provider's independent retry budget.
    if (state.count>=maxRetries) {
      active.delete(session)
      if (!state.exhausted) record({sessionId,kind:'exhausted',category,retry:state.count,maxRetries})
      state.exhausted=true
      return
    }
    const info={turn,step,retryId:state.retryId,retry:++state.count}
    const delay=Math.max(retryDelayMs,Math.ceil(failure.providerRetryAfterMs??0))
    const slot={sessionId,kind:'retry',category,until:Date.now()+delay,retry:info.retry,maxRetries}
    const combined=AbortSignal.any([signal,lifetime.signal])
    pending.set(info.retryId,slot)
    try {
      session.append('llm/retry',{...info,provider,mode:'normal',policyKey,maxRetries,delayMs:delay,failure})
      record(slot)
      if (!await waitForRetry(combined,slot,delay) || combined.aborted || !settings().enabled) {
        active.delete(session)
        record({sessionId,kind:'cancelled',category})
        return
      }
      session.append('llm/retry-started',info)
      if (combined.aborted) return
      active.set(session,{sessionId,turn,step,category})
      return {kind:'retry'}
    } finally {
      pending.delete(info.retryId)
    }
  }, {prepend:true})
}
