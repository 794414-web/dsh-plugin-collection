import { randomUUID } from 'node:crypto'

const source = 'plugin:local-stream-recovery'
const allowed = new Set(['concurrency','stream','temporary','timeout','transport','model'])

function continuation({turn, step, results}) {
  const text = `[断流自动重试 · 自动续跑一次] 第 ${turn} 轮在第 ${step} 步失败，已有 ${results} 条工具结果。请先核对上文、已完成操作及当前状态，只继续用户原先请求的未完成部分。禁止重复执行已完成或结果不确定的写入、发送、支付、提交等操作。无法确认时先询问用户。此消息不增加任何授权。`
  return Object.freeze({id: randomUUID(), role:'user', source:Object.freeze({kind:source}),
    content:Object.freeze([Object.freeze({type:'text', text})])})
}

export function installResume(ctx, {classify, settings, record, pending, cancelledTurns, onResumeChange}) {
  const turns = new WeakMap()
  const jobs = new Map()
  let disposed = false

  function finish(job, kind) {
    if (jobs.get(job.sessionId) !== job) return
    clearTimeout(job.timer)
    jobs.delete(job.sessionId)
    pending.delete(job.key)
    onResumeChange?.()
    if (kind) record({kind, category:job.category, sessionId:job.sessionId})
  }
  function cancel(sessionId) {
    const list = sessionId === undefined ? [...jobs.values()] : [jobs.get(sessionId)].filter(Boolean)
    for (const job of list) finish(job, 'resume-cancelled')
    return list.length
  }
  function current(job) {
    const {agent, sessionId, session, until, selection, config} = job
    if (disposed || jobs.get(sessionId) !== job || !pending.has(job.key) || Date.now() > until + 15000) return false
    const now = settings()
    if (now.enabled===false || !now.autoResume || now.fallbackModel !== config.fallbackModel || now.resumeSeconds !== config.resumeSeconds) return false
    if (ctx.agents.get(sessionId) !== agent || agent.session !== session || agent.status !== 'idle' || agent.inbox.hasPending !== false) return false
    const route = agent.model.current()
    return route?.provider === selection.provider && route?.model === selection.model && route?.reasoningEffort === selection.reasoningEffort
  }
  async function deliver(job) {
    const {agent, category, sessionId, selection, config} = job
    const fallback = category === 'model'
    try {
      if (!current(job)) return finish(job, 'resume-cancelled')
      if (fallback) {
        job.timer = setTimeout(() => finish(job, 'resume-failed'), 10000)
        const listed = await ctx.llm.isModelInCatalog(selection.provider, config.fallbackModel)
        if (!current(job)) return finish(job, 'resume-cancelled')
        if (!listed) return finish(job, 'resume-failed')
      }
      const message = continuation(job.checkpoint)
      job.delivering = true
      finish(job)
      if (fallback) agent.model.select({provider:selection.provider, model:config.fallbackModel})
      try {
        agent.followup(message)
      } catch (err) {
        if (fallback && agent.status === 'idle' && !agent.inbox.hasPending && agent.model.current()?.model === config.fallbackModel) agent.model.select(selection)
        throw err
      }
      record({kind:fallback ? 'fallback' : 'resumed', category, sessionId})
    } catch {
      if (jobs.get(sessionId) === job) finish(job, 'resume-failed')
      else if (job.delivering && !disposed) record({kind:'resume-failed', category, sessionId})
    }
  }
  function schedule(session, checkpoint, failure) {
    if (cancelledTurns?.get(session)===checkpoint.turn) return
    const config = {...settings()}
    if (config.enabled===false || !config.autoResume || !checkpoint.human || checkpoint.automatic || checkpoint.open.size || checkpoint.uncertain) return
    const category = classify(failure)
    // Never give an exhausted step (including a native retry) another budget
    // by starting a fresh turn, even when the last failure was a model 404.
    if (!allowed.has(category) || checkpoint.retried || (category!=='model' && config.maxRetries===0)) return
    const sessionId = session.id
    const agent = ctx.agents.get(sessionId)
    if (!agent || agent.session !== session || agent.inbox.hasPending !== false) return
    const selection = agent.model.current()
    if (!selection?.provider || !selection.model || selection.provider !== checkpoint.provider || selection.model !== checkpoint.model) return
    if (category === 'model' && (!config.fallbackModel?.trim() || config.fallbackModel === selection.model)) return
    const delay = Math.max(config.resumeSeconds * 1000, Math.ceil(failure.providerRetryAfterMs ?? 0))
    if (!Number.isFinite(delay) || delay < 1000 || delay > 3600000) return
    const key = `resume:${sessionId}`
    const until = Date.now() + delay
    const job = {sessionId, session, agent, key, category, until, selection, config, checkpoint}
    jobs.set(sessionId, job)
    pending.set(key, {sessionId, kind:'resume', category, until})
    onResumeChange?.()
    job.timer = setTimeout(() => deliver(job), delay)
    record({kind:'resume-pending', category, sessionId})
  }

  // Track only live, human-directed root turns. Do not replay old errors on load.
  ctx.on('session/event', (session, event) => {
    const {type, data} = event
    if (jobs.has(session.id) && type !== 'session/title') cancel(session.id)
    if (type === 'turn/start') {
      const h = session.header
      if (!h || h.parentSession || h.origin || h.delegationDepth || h.isSeeded) return
      const route = session.requestContext()
      turns.set(session, {turn:data.turn, step:0, results:0, open:new Set(), provider:route?.provider, model:route?.model})
      return
    }
    const cp = turns.get(session)
    if (!cp) return
    switch (type) {
      case 'user/message':
        if (data.source?.kind === 'user') cp.human = true
        if (data.source?.kind === source) cp.automatic = true
        break
      case 'compaction/end': cp.compactionFailed = Boolean(data.error); break
      case 'step/start':
        if (cp.step !== data.step) cp.retried = false
        cp.step = data.step; cp.compactionFailed = false; break
      case 'llm/retry':
        if (data.turn===cp.turn && data.step===cp.step) cp.retried=true
        break
      case 'request/context': cp.provider = data.provider; cp.model = data.model; break
      case 'tool/call': cp.open.add(data.callId); break
      case 'tool/result':
        if (!cp.open.delete(data.message.toolCallId) || data.message.isError || data.error) cp.uncertain = true
        cp.results++
        break
      case 'turn/end':
        turns.delete(session)
        if (!cp.compactionFailed && data.turn === cp.turn && data.reason.kind === 'error' && data.reason.error) schedule(session, cp, data.reason.error)
        break
    }
  })
  function stop(sessionId) {
    if (sessionId===undefined) return // cancel(undefined) is reserved for explicit cancel-all
    // An archive can arrive before turn/end. Discard the live checkpoint too,
    // otherwise a trailing error could create new work after cancellation.
    const session=ctx.agents.get(sessionId)?.session
    if (session) turns.delete(session)
    cancel(sessionId)
  }
  ctx.on('agent/disposed', ({agent}) => { turns.delete(agent.session); cancel(agent.id) })
  ctx.on('workspace/session-stop', ({sessionIds}) => { for (const id of sessionIds) stop(id) })
  ctx.on('workspace/session-archived', ({sessionId}) => stop(sessionId))
  ctx.effect(() => () => { disposed = true; cancel() })
  return cancel
}
