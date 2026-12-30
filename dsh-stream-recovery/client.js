window.__ModuleLoader__.load({
  id: '@local/dsh-stream-recovery',
  factory(require) {
    const React = require('react')
    const {createElement: h, useEffect, useState, useRef, useSyncExternalStore} = React
    const slotId = 'local-stream-recovery-panel'
    // Old builds left their dictionaries in the live page on unload. Own a
    // separate locale namespace and release it on subsequent hot reloads.
    const ns = 'local-stream-recovery-messages'
    const labels = {
      title:['断流恢复','Stream recovery'], close:['关闭','Close'], save:['保存设置','Save settings'],
      settings:['全局设置','Global settings'], activity:['恢复记录','Activity'], waiting:['等待中','Pending'],
      scope:['这些设置适用于当前 DSH 配置中的所有会话，仅所有者可修改。','These settings apply to all sessions in this DSH profile. Only the owner can change them.'],
      enabled:['启用断流恢复','Enable stream recovery'], autoResume:['符合条件时自动续跑一次','Resume eligible turns once'],
      disabledHelp:['关闭后由 DSH 处理重试，不会修改提供商的策略。','When off, DSH handles retries. Provider policies do not change.'],
      maxRetries:['普通对话每步最多重试（0–10 次）','Chat retries per step (0–10)'],
      resumeSeconds:['续跑等待（10–300 秒）','Resume delay (10–300 seconds)'], fallbackModel:['备用模型 ID（同提供商）','Fallback model ID (same provider)'],
      optional:['留空不切换','Leave blank to disable'],
      policy:['仅对明确的临时故障重试，至少等 2 秒并遵守服务端等待要求。设为 0 关闭普通重试和同模型续跑。压缩单独最多重试 3 次。','Only transient failures are retried, after at least 2 seconds or the server delay if longer. Set 0 to disable chat retries and same-model resumption. Compaction has a separate 3-retry limit.'],
      resumeHelp:['自动续跑只用于未重试过的人工对话步骤，不会在重试耗尽后再次发送。','Auto-resume covers human turns with no retry on the failed step. It does not restart exhausted retries.'],
      fallbackHelp:['仅在开启自动续跑且明确收到模型 404 错误时切换。只填模型 ID，不含提供商前缀。','Requires auto-resume and an explicit model 404. Enter just the model ID, without a provider prefix.'],
      note:['重试和续跑可能额外计费。保存会重载插件，取消等待中的重试和续跑，并清空恢复记录。','Retries and resumptions may cost extra. Saving reloads the plugin, cancels pending retries and resumptions, and clears activity.'],
      saved:['设置已保存','Settings saved'], cancelledAll:['已取消待续跑任务','Pending resumptions cancelled'],
      saving:['正在保存…','Saving…'], reload:['重新读取','Reload settings'],
      unavailable:['无法刷新，已显示的数据可能过期。请检查插件与连接。','Cannot refresh. Displayed data may be stale. Check the plugin and connection.'],
      denied:['仅所有者可访问。请检查登录状态后重新打开。','Owner access required. Check your sign-in and reopen.'],
      rejected:['未能保存。请检查设置值和当前配置的写入权限。','Could not save. Check the values and write access to this profile.'],
      conflict:['另一项操作正在进行，请稍后重试。','Another operation is in progress. Try again shortly.'],
      changed:['待续跑任务已变化，未执行取消。请重新核对。','Pending resumptions changed. Nothing cancelled. Review the list again.'],
      error:['无法确认操作结果，请重新打开核对。','Operation unconfirmed. Reopen to verify the result.'],
      cancel:['取消所有会话的待续跑任务','Cancel pending resumptions in all sessions'], confirm:['确认取消所有会话的续跑','Confirm cancellation across all sessions'],
      back:['返回','Back'], empty:['暂无记录','No activity yet'], idle:['当前没有等待任务','No pending operations'],
      retry:['重试','Retry'], recovered:['已恢复','Recovered'], failed:['失败','Failed'], unknown:['未知','Unknown'],
      'compact-retry':['压缩重试','Compaction retry'], 'compact-failed':['压缩失败','Compaction failed'], compacting:['压缩中','Compacting'],
      credentials:['密钥无效或无权限','Check credentials or permissions'], quota:['额度或余额不足','Insufficient credit or quota'],
      context:['上下文过长','Context too long'], invalid:['请求不被接受','Request rejected'], truncated:['摘要达到输出上限','Summary output limit reached'],
      emptySummary:['未生成文字摘要','No text summary returned'], notSmaller:['摘要不比原文短','Summary not shorter than input'],
      backoff:['等待时间无效或超过上限','Invalid or excessive retry delay'], noRetry:['未重试','Not retried'], retries:['重试次数','Retries'],
      uncertain:['投递结果不确定，请人工核对','Delivery uncertain. Check before retrying.'], exhausted:['已达重试上限','Retry limit reached'], stopped:['已停止重试','Retry stopped'],
      'resume-pending':['待续跑','Pending resume'], 'resume-cancelled':['续跑已取消','Resume cancelled'],
      'resume-failed':['续跑失败','Resume failed'], resumed:['已续跑','Resumed'],
      resume:['续跑','Resume'], cancelled:['已取消','Cancelled'], concurrency:['并发受限','Concurrency limit'],
      stream:['断流','Interrupted stream'], timeout:['超时','Timeout'], transport:['连接异常','Connection error'],
      temporary:['临时服务异常','Temporary failure'], permanent:['非临时错误','Non-transient error'], model:['模型不可用','Model unavailable'],
      server:['服务异常','Server error'], fallback:['备用模型','Fallback'], here:['当前会话','This session'],
      off:['已关闭','Off'], loading:['正在读取','Loading'], now:['即将执行','Due'], seconds:['秒','s'],
    }
    const css = `
      .lsr-open,.lsr-panel button,.lsr-panel input{font:inherit;color:inherit;border-radius:8px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);padding:6px 10px}
      .lsr-open,.lsr-panel button{cursor:pointer}.lsr-open{background:none;border:0;font-size:12px;color:var(--dsw-alias-label-secondary);padding:3px 6px;white-space:nowrap}
      .lsr-open:hover,.lsr-panel button:hover{background:var(--dsw-alias-bg-layer-2)}
      .lsr-open.lsr-failed{color:var(--dsw-alias-state-error-primary);white-space:normal;overflow-wrap:anywhere;text-align:start}
      dialog.lsr-panel{box-sizing:border-box;position:fixed;inset:0;margin:auto;width:min(470px,94vw);max-height:85dvh;overflow:auto;border-radius:16px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);padding:18px;font-size:13px;line-height:1.5;overscroll-behavior:contain}
      .lsr-config{min-width:0;max-width:100%;font-size:14px;line-height:1.5;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
      .lsr-panel::backdrop{background:color-mix(in srgb,var(--dsw-alias-label-primary) 16%,transparent)}
      .lsr-panel header,.lsr-panel label,.lsr-panel .lsr-row{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:8px 0;flex-wrap:wrap}
      .lsr-panel header{font-weight:600;font-size:17px;margin:0}.lsr-panel h3{font-size:13px;margin:16px 0 6px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px}
      .lsr-panel input{box-sizing:border-box;max-width:100%;min-width:0}.lsr-panel input[type=number]{width:84px}.lsr-panel input[type=text]{width:100%}.lsr-panel input[type=checkbox]{width:18px;height:18px;accent-color:var(--dsw-alias-brand-primary)}
      .lsr-panel form{margin:0}.lsr-panel p{margin:6px 0 14px}.lsr-panel .lsr-save{border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px;justify-content:flex-start}
      .lsr-panel .lsr-save span{flex:1 1 140px}.lsr-panel .lsr-save button:not(:disabled){border-color:var(--dsw-alias-brand-primary)}
      .lsr-panel progress{width:100%;height:5px;accent-color:var(--dsw-alias-brand-primary)}
      .lsr-panel .lsr-note,.lsr-panel time{color:var(--dsw-alias-label-secondary);font-size:12px}.lsr-panel .lsr-bad{color:var(--dsw-alias-state-error-primary)}
      .lsr-panel .lsr-action{color:var(--dsw-alias-brand-primary);font-weight:600}.lsr-panel button:disabled{opacity:.55;cursor:default}
      .lsr-panel .lsr-list{max-height:190px;overflow:auto;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
    `
    async function request(payload, signal) {
      const res = await fetch('/api/local-stream-recovery/v2', {
        credentials:'same-origin', mode:'same-origin', cache:'no-store', redirect:'error', signal,
        ...(payload ? {method:'POST', headers:{'Content-Type':'application/json','X-Stream-Recovery':'1'},body:JSON.stringify(payload)} : {})
      })
      if (!res.ok) throw new Error(String(res.status))
      const data = await res.json()
      if (!data?.settings || !Array.isArray(data.pending) || !Array.isArray(data.history)) throw new Error('Invalid snapshot')
      return data
    }
    return {
      inject:['slots','locale'],
      apply(ctx) {
        const dictionary=i=>Object.fromEntries(Object.entries(labels).map(([key,pair])=>[key,pair[i]]))
        ctx.effect(()=>ctx.locale.register(ns,{zh:dictionary(0),en:dictionary(1)}))
        const t = ctx.locale.bind(ns)
        const subscribe = fn => ctx.locale.subscribe(fn)
        const locale = () => ctx.locale.getSnapshot()
        const title = key => Object.hasOwn(labels,key)?t(key):String(key||'—')
        function describe(row) {
          const kind=row.kind==='exhausted' && row.maxRetries===0?'noRetry':row.kind
          const parts=[kind,row.category].filter((v,j,a)=>v&&a.indexOf(v)===j).map(title)
          if (row.status) parts.push(`HTTP ${row.status}`)
          if (row.maxRetries && Number.isInteger(row.retry)) parts.push(`${row.retry}/${row.maxRetries}`)
          if (row.kind==='compact-retry') parts.push(`${row.retry}/3`)
          if (row.kind==='compact-failed') parts.push(row.retry ? `${t('retries')}: ${row.retry}/3` : t('noRetry'))
          return parts.join(' · ')
        }

        function Dock({sessionId}) {
          useSyncExternalStore(subscribe,locale)
          const dialog = useRef(null)
          const [open,setOpen] = useState(false)
          const [failure,setFailure] = useState(null)
          const [compacting,setCompacting] = useState(false)
          // A live end event only invalidates the owner's status. Don't read
          // error bodies, scan old messages, or poll when the panel is closed.
          const source = ctx.get('sessions')?.binding(sessionId)?.eventSource
          useEffect(()=>{
            setFailure(null);setCompacting(false)
            if (!source) return
            let controller,timer
            async function readFailure(id,signal,attempt=0) {
              try {
                const value=await request(null,AbortSignal.any([signal,AbortSignal.timeout(8000)]))
                const row=value.history.find(r=>r.kind==='compact-failed' && r.sessionId===sessionId && r.compactionId===id)
                if (!signal.aborted && row) setFailure(row)
              } catch (err) {
                // Don't surface cancellations as errors or retry denied access.
                if (!signal.aborted && !attempt && !['401','403'].includes(err.message)) {
                  timer=setTimeout(()=>readFailure(id,signal,1),1000)
                }
              }
            }
            const unsubscribe=source.subscribe(()=>{
              const {change}=source.getSnapshot()
              if (change.kind==='replace') {
                clearTimeout(timer);controller?.abort();setCompacting(false);setFailure(null)
                return
              }
              if (change.kind!=='append') return
              for (const {event} of change.entries) {
                if (event.type!=='compaction/end' && event.type!=='compaction/start') continue
                clearTimeout(timer);controller?.abort();setFailure(null)
                setCompacting(event.type==='compaction/start')
                if (event.type!=='compaction/end' || !event.data.error) continue
                controller=new AbortController()
                readFailure(event.data.compactionId,controller.signal)
              }
            })
            return ()=>{unsubscribe();clearTimeout(timer);controller?.abort()}
          },[source,sessionId])
          const alert = failure?.sessionId===sessionId ? failure : null
          return h(React.Fragment,null,h('style',null,css),
            h('button',{type:'button',className:alert?'lsr-open lsr-failed':'lsr-open','aria-haspopup':'dialog','aria-live':'polite',title:alert?describe(alert):undefined,onClick:()=>{
              setOpen(true);dialog.current.showModal()
            }},'↻ ',t('title'),alert?` · ${t('compact-failed')} · ${title(alert.category)}`:compacting?` · ${t('compacting')}`:''),
            h('dialog',{ref:dialog,className:'lsr-panel','aria-label':t('title'),onClose:()=>{setOpen(false);setFailure(null)},onKeyDown:e=>e.stopPropagation()},
              h('header',null,t('title'),h('button',{type:'button','aria-label':t('close'),onClick:()=>dialog.current.close()},'×')),
              alert&&h('div',{role:'alert',className:'lsr-bad'},describe(alert)),
              open && h(RecoveryPanel,{sessionId,setFailure})))
        }

        function BundleConfig({view}) {
          if (view!=='page') return null
          return h('div',{className:'lsr-panel lsr-config'},h('style',null,css),h(RecoveryPanel))
        }

        // Only the open chat dialog supplies a session. The bundle page reads
        // one snapshot, then uses the owner's save response, never a poll.
        function RecoveryPanel({sessionId,setFailure}) {
          useSyncExternalStore(subscribe,locale)
          const activity = sessionId!==undefined
          const [data,setData] = useState(null)
          const [offline,setOffline] = useState(false)
          const [denied,setDenied] = useState(false)
          const [actionInFlight,setActionInFlight] = useState(null)
          const busy = actionInFlight!==null
          const [notice,setNotice] = useState('')
          const [confirm,setConfirm] = useState(null)
          const [now,setNow] = useState(Date.now)
          const [reload,setReload] = useState(0)
          const loaded = !activity && !!data
          function resetAccess() {
            setDenied(true);setOffline(false);setData(null);setConfirm(null);setNotice('');setFailure?.(null)
          }
          useEffect(()=>{
            if (loaded || busy || denied) return
            let timer
            const controller = new AbortController()
            async function refresh() {
              try {
                const value = await request(null, AbortSignal.any([controller.signal,AbortSignal.timeout(8000)]))
                if (controller.signal.aborted) return
                setData(value); setOffline(false)
                if (activity) setConfirm(old=>old===value.resumeVersion?old:null)
              } catch (err) {
                if (controller.signal.aborted) return
                if (['401','403'].includes(err.message)) { resetAccess(); return }
                setOffline(true);setConfirm(null)
              }
              if (activity && !controller.signal.aborted) timer = setTimeout(refresh,2500)
            }
            refresh()
            const tick = activity ? setInterval(()=>setNow(Date.now()),1000) : undefined
            return ()=>{controller.abort(); clearTimeout(timer); clearInterval(tick)}
          },[activity,loaded,busy,denied,reload])
          async function act(action,patch) {
            if (busy || denied || offline || (action==='cancel' && (!confirm || confirm!==data?.resumeVersion))) return
            setActionInFlight(action); setNotice(''); setConfirm(null)
            try {
              const value = await request(action==='cancel'?{action,resumeVersion:confirm}:{action,patch},AbortSignal.timeout(30000))
              setData(value); setOffline(false)
              setNotice(action==='cancel'?'cancelledAll':'saved')
              return true
            } catch (err) {
              if (['401','403'].includes(err.message)) resetAccess()
              else if (err.message==='409') setNotice(action==='cancel'?'changed':'conflict')
              else setNotice(action==='update' && err.message==='422'?'rejected':'error')
            }
            finally { setActionInFlight(null) }
          }
          const count = activity && data ? data.pending.filter(r=>r.kind==='resume'||r.kind==='resume-pending').length : 0
          function entries(items, pending) {
            return h('div',{className:'lsr-list'},items.length?items.map((row,i)=>{
              const left = Math.ceil((row.until-now)/1000)
              const id = String(row.sessionId??'')
              return h('div',{key:i,className:'lsr-row'},
                h('span',{title:id,className:'lsr-note'},id===sessionId?t('here'):id.slice(-8)),
                h('span',{className:row.kind==='compact-failed'?'lsr-bad':undefined},describe(row),
                  /^[0-9a-f]{8}$/i.test(row.fingerprint)?' #'+row.fingerprint:''),
                pending?h('strong',{className:'lsr-action'},left>0?left+t('seconds'):t('now')):h('time',{title:new Date(row.time).toLocaleString()},new Date(row.time).toLocaleTimeString()))
            }):h('span',{className:'lsr-note'},t(pending?'idle':'empty')))
          }
          return h(React.Fragment,null,
            offline && h('div',{className:'lsr-row'},h('span',{role:'alert',className:'lsr-bad'},t('unavailable')),
              !activity && h('button',{type:'button',onClick:()=>{setOffline(false);setReload(n=>n+1)}},t('reload'))),
            denied && h('div',{role:'alert',className:'lsr-bad'},t('denied')),
            (!data&&!offline&&!denied||busy)&&h('progress',{'aria-label':t(actionInFlight==='update'?'saving':'loading')}),
            data&&activity&&h(React.Fragment,null,
              h('h3',null,t('waiting'),' · ',data.pending.length),entries(data.pending,true),
              count>0 && h('div',{className:'lsr-row'},
                h('button',{type:'button',disabled:busy||offline||!data.resumeVersion,onClick:()=>confirm?act('cancel'):setConfirm(data.resumeVersion)},t(confirm?'confirm':'cancel'),` (${count})`),
                confirm&&h('button',{type:'button',onClick:()=>setConfirm(null)},t('back'))),
              h('h3',null,t('settings'))),
            data&&h(SettingsForm,{settings:data.settings,actionInFlight,offline,notice,setNotice,save:patch=>act('update',patch)}),
            data&&activity&&h(React.Fragment,null,h('h3',null,t('activity')),entries(data.history,false)))
        }

        function SettingsForm({settings,actionInFlight,offline,notice,setNotice,save}) {
          const [changes,setChanges] = useState({})
          const busy = actionInFlight!==null
          const s = {...settings,...changes}
          // A reverted field must not overwrite a concurrent edit or reload the
          // plugin (which would also cancel pending work) for an empty update.
          const patch = Object.fromEntries(Object.entries(changes).filter(([key,value])=>value!==settings[key]))
          const dirty = Object.keys(patch).length>0
          const error = notice && !['saved','cancelledAll'].includes(notice)
          async function submit(e) {
            e.preventDefault();e.stopPropagation()
            if (dirty && await save(patch)) setChanges({})
          }
          function input(key, type='checkbox', min, max) {
            const check = type==='checkbox'
            return h('label',null,t(key),h('input',{name:key,type,min,max,disabled:busy,
              ...(check?{checked:!!s[key],role:'switch','aria-checked':!!s[key]}:{value:s[key]??'',required:type==='number'}),
              ...(type==='text'?{maxLength:128,placeholder:t('optional'),autoComplete:'off',spellCheck:false}:{}),
              onChange:e=>{
                const value = check?e.target.checked:type==='number' && e.target.value!==''?Number(e.target.value):e.target.value
                setChanges(prev=>{
                  const next = {...prev,[key]:value}
                  if (value===settings[key]) delete next[key]
                  return next
                })
                setNotice('')
              }}))
          }
          const help = key=>h('p',{className:'lsr-note'},t(key))
          return h('form',{onSubmit:submit,'aria-label':t('settings')},
            help('scope'),input('enabled'),!s.enabled&&help('disabledHelp'),
            input('maxRetries','number',0,10),help('policy'),
            input('autoResume'),help('resumeHelp'),input('resumeSeconds','number',10,300),
            input('fallbackModel','text'),help('fallbackHelp'),help('note'),
            h('div',{className:'lsr-row lsr-save'},
              h('button',{type:'submit',className:'lsr-action',disabled:offline||busy||!dirty},t(actionInFlight==='update'?'saving':'save')),
              h('span',{role:error?'alert':'status',className:error?'lsr-bad':'lsr-note'},notice&&t(notice))))
        }
        const name = 'conversation.composer.dock'
        ctx.slots.inject(name,()=>ctx.slots.register({name,id:slotId,order:5,label:()=>t('title')},Dock))
        const config = 'plugins.bundle.config'
        ctx.slots.inject(config,()=>ctx.slots.register({name:config,key:'@local/dsh-stream-recovery'},BundleConfig))
      }
    }
  }
})
