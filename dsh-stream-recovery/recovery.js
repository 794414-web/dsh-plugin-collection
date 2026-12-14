import { randomUUID, createHash } from 'node:crypto'

const schedule = [3,5,10,20,30,60,60,60,60,60]
const defaults = { enabled:true, maxRetries:10, spacingSeconds:3, autoResume:true, resumeSeconds:30, fallbackModel:'' }
export function validate(input) {
  const settings = {...defaults, ...input}
  const {enabled,maxRetries,spacingSeconds,autoResume,resumeSeconds,fallbackModel} = settings
  const inRange = (n,min,max) => Number.isInteger(n) && n>=min && n<=max
  if (Object.keys(settings).some(k=>!Object.hasOwn(defaults,k)) || typeof enabled!=='boolean' || typeof autoResume!=='boolean' ||
      !inRange(maxRetries,1,10) || !inRange(spacingSeconds,1,30) || !inRange(resumeSeconds,10,300) ||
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

export function installRecovery(ctx,{settings,record,pending},delays=schedule) {
  if (!Array.isArray(delays) || delays.length>10 || !delays.every(n=>Number.isInteger(n)&&n>=1&&n<=300)) throw Error('Invalid delaysSeconds')
  const steps=new WeakMap(), active=new WeakMap(), lifetime=new AbortController()
  const queue=createQueue(settings().spacingSeconds*1000)
  ctx.effect(()=>()=>lifetime.abort())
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
    if (!config.enabled || retryPolicy?.mode==='always') return next()
    const handled=await next()
    if (handled || signal.aborted || lifetime.signal.aborted) return handled
    const category=classify(failure), sessionId=agent.id
    if (['unknown','model','permanent'].includes(category)) {
      const fingerprint=createHash('sha256').update(String(failure.code)).digest('hex').slice(0,8)
      record({sessionId,kind:category==='unknown'?'unknown':'failed',category,fingerprint})
      return
    }
    let state=steps.get(agent)
    if (!state || state.turn!==turn || state.step!==step) {
      state={turn,step,count:0,retryId:randomUUID()}
      steps.set(agent,state)
    }
    const maxRetries=Math.min(config.maxRetries,delays.length)
    if (state.count>=maxRetries) return
    const info={turn,step,retryId:state.retryId,retry:++state.count}
    const delay=Math.ceil(Math.max(delays[info.retry-1]*1000,failure.providerRetryAfterMs || 0))
    const slot={sessionId,kind:'retry',category,until:Date.now()+delay}
    const abort=new AbortController()
    const combined=AbortSignal.any([signal,lifetime.signal,abort.signal])
    const waiting=queue(provider,slot.until,slot,combined)
    pending.set(info.retryId,slot)
    try {
      agent.session.append('llm/retry',{...info,provider,mode:'normal',policyKey:'local-stream-recovery/v1',maxRetries,delayMs:Math.max(delay,slot.until-Date.now()),failure})
      record({...slot,retry:info.retry})
      if (!await waiting || combined.aborted) {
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
  })
}
