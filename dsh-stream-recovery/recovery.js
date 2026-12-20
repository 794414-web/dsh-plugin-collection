import { randomUUID, createHash } from 'node:crypto'

const retryDelayMs = 2000
const defaults = { enabled:true, autoResume:true, resumeSeconds:30, fallbackModel:'' }
export function validate(input) {
  // Ignore settings from older releases; retries are now fixed at two seconds and unbounded.
  const {maxRetries,spacingSeconds,delaysSeconds,...current} = input ?? {}
  const settings = {...defaults, ...current}
  const {enabled,autoResume,resumeSeconds,fallbackModel} = settings
  const inRange = (n,min,max) => Number.isInteger(n) && n>=min && n<=max
  if (Object.keys(settings).some(k=>!Object.hasOwn(defaults,k)) || typeof enabled!=='boolean' || typeof autoResume!=='boolean' ||
      !inRange(resumeSeconds,10,300) ||
      typeof fallbackModel!=='string' || !/^(?:[\w][\w.:-]{0,127})?$/.test(fallbackModel) || /^(sk-|ghp_|github_pat_)/i.test(fallbackModel)) throw Error('Invalid recovery settings')
  return settings
}

export function classify(failure = {}) {
  const {code='',message='',status,providerRetryAfterMs=0} = failure ?? {}
  const text = `${code} ${message}`
  if (!Number.isFinite(providerRetryAfterMs) || providerRetryAfterMs>300000 ||
    /unauthoriz|forbidden|authentication|invalid[ _-]?api[ _-]?key|missing_credential|insufficient|quota|billing|balance|payment required|context_length|session_turn_limit|cyber_policy|content_filter|cancelled|canceled|request aborted|user aborted|余额|欠费|鉴权|额度|密钥|主动停止/i.test(text)) return 'permanent'
  if (status===404 && /model .*(?:not supported|not found|does not exist)/i.test(text)) return 'model'
  if (status>=400 && status<500 && ![408,429].includes(status)) return 'permanent'
  if (/gateway_concurrency_limit|concurrency limit exceeded|并发超限/i.test(text) || status===429) return 'concurrency'
  if (/upstream_http2_stream_error|upstream_stream_read_error|upstream response stream was interrupted|upstream HTTP\/2 stream failed|上游响应在完成前中断|stream ended before a terminal response event|malformed server-sent event JSON/i.test(text)) return 'stream'
  if (code==='ABORTED') return 'permanent'
  if (status===408 || code==='TIMEOUT' || /stream idle timeout|ETIMEDOUT/i.test(text)) return 'timeout'
  if (code==='TRANSPORT' || /UND_ERR_SOCKET|ECONNRESET|EAI_AGAIN/i.test(text)) return 'transport'
  if (/\b(upstream_error|upstream_unavailable|upstream request failed|service temporarily unavailable)\b/i.test(text) || [500,502,503,504].includes(status)) return 'temporary'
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

export function installRecovery(ctx,{settings,record,pending}) {
  const steps=new WeakMap(), active=new WeakMap(), lifetime=new AbortController()
  const compactionCalls=new WeakSet()
  const waitForRetry=signal=>new Promise(resolve=>{
    if (signal.aborted) return resolve(false)
    const timer=setTimeout(()=>{signal.removeEventListener('abort',cancel);resolve(true)},retryDelayMs)
    function cancel(){clearTimeout(timer);resolve(false)}
    signal.addEventListener('abort',cancel,{once:true})
  })
  ctx.effect(()=>()=>lifetime.abort())
  ctx.on('llm/stream', (options,next)=>{
    if (options.purpose!=='compaction' || compactionCalls.has(options) || !settings().enabled) return next()
    return (async function*(){
      const signal=AbortSignal.any([lifetime.signal,...(options.signal ? [options.signal] : [])])
      signal.throwIfAborted()
      let stream=next(), retry=0
      const retryId=randomUUID()
      for (;;) {
        signal.throwIfAborted()
        const chunks=[]
        let failure
        for await (const chunk of stream) {
          signal.throwIfAborted()
          chunks.push(chunk)
          if (chunk.type==='finish' && chunk.reason.kind==='error') failure=chunk.reason.failure
        }
        signal.throwIfAborted()
        const config=settings(), category=classify(failure)
        if (!failure || !config.enabled) {
          yield* chunks
          return
        }
        const delay=retryDelayMs
        const slot={sessionId:options.sessionId,kind:'retry',category,until:Date.now()+delay}
        pending.set(retryId,slot)
        record({...slot,retry:++retry})
        try {
          if (!await waitForRetry(signal)) signal.throwIfAborted()
          signal.throwIfAborted()
        } finally { pending.delete(retryId) }
        // Waterfall continuations are single-use; a fresh call re-enters the
        // supported LLM seam while this identity guard skips only our wrapper.
        const request={...options,signal}
        compactionCalls.add(request)
        stream=ctx.llm.stream(request)
      }
    })()
  })
  ctx.on('session/event',(session,e)=>{
    const entry=active.get(session)
    if (!entry || e.data?.turn!==entry.turn) return
    if (e.type==='assistant/message' || e.type==='turn/end') {
      active.delete(session)
      const kind=e.type==='assistant/message'||e.data.reason?.kind==='completed'?'recovered':e.data.reason?.kind==='error'?'failed':'cancelled'
      record({...entry,kind})
    }
  })
  ctx.on('agent/request-error', async (p,next)=>{
    const {agent,turn,step,provider,failure,signal,retryPolicy}=p
    const config=settings()
    if (!config.enabled) return next()
    if (signal.aborted || lifetime.signal.aborted || failure?.code==='ABORTED') return
    const category=classify(failure), sessionId=agent.id
    let state=steps.get(agent)
    if (!state || state.turn!==turn || state.step!==step) {
      state={turn,step,count:0,retryId:randomUUID()}
      steps.set(agent,state)
    }
    const info={turn,step,retryId:state.retryId,retry:++state.count}
    const delay=retryDelayMs
    const slot={sessionId,kind:'retry',category,until:Date.now()+delay}
    const abort=new AbortController()
    const combined=AbortSignal.any([signal,lifetime.signal,abort.signal])
    pending.set(info.retryId,slot)
    try {
      agent.session.append('llm/retry',{...info,provider,mode:'always',policyKey:'local-stream-recovery/v2',delayMs:delay,failure})
      record({...slot,retry:info.retry})
      if (!await waitForRetry(combined) || combined.aborted) {
        active.delete(agent.session)
        record({sessionId,kind:'cancelled',category})
        return
      }
      agent.session.append('llm/retry-started',info)
      active.set(agent.session,{sessionId,turn,step,category})
      return {kind:'retry'}
    } finally {
      pending.delete(info.retryId)
      abort.abort()
    }
  }, {prepend:true})
}
