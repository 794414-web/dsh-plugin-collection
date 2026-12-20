window.__ModuleLoader__.load({
  id: '@local/dsh-stream-recovery',
  factory(require) {
    const React = require('react')
    const {createElement: h, useEffect, useState, useRef, useSyncExternalStore} = React
    const ns = 'local-stream-recovery-panel'
    const labels = {
      title:['断流恢复','Stream recovery'], close:['关闭','Close'], save:['保存设置','Save settings'],
      settings:['全局设置','Global settings'], activity:['恢复记录','Activity'], waiting:['等待中','Pending'],
      enabled:['启用自动重试','Enable retries'], autoResume:['失败后自动续跑','Resume after failure'],
      resumeSeconds:['续跑等待（秒）','Resume delay (seconds)'], fallbackModel:['备用模型 ID（同提供商）','Fallback model ID (same provider)'],
      optional:['留空不切换','Leave blank to disable'], policy:['所有模型请求失败均每 2 秒无限重试；手动停止和插件卸载会取消等待。','Every failed model request retries indefinitely every 2 seconds; manual stop and plugin unload cancel waiting.'], note:['无限重试可能持续产生费用，或在无效密钥、额度不足时一直等待。保存会重新加载插件。','Unlimited retries may incur ongoing charges or wait indefinitely for invalid keys or exhausted quotas. Saving reloads the plugin.'],
      saved:['设置已保存','Settings saved'], cancelledAll:['已取消待续跑任务','Pending resumptions cancelled'],
      unavailable:['无法读取恢复状态，请检查插件与连接。','Cannot read status. Check the plugin and connection.'],
      error:['操作未确认，请检查参数并重新打开面板核对。','Operation unconfirmed. Check the values and reopen to verify.'],
      cancel:['取消所有待续跑任务','Cancel all pending resumptions'], confirm:['确认取消全部续跑','Confirm cancellation'],
      back:['返回','Back'], empty:['暂无记录','No activity yet'], idle:['当前没有等待任务','No pending operations'],
      retry:['重试','Retry'], recovered:['已恢复','Recovered'], failed:['失败','Failed'], unknown:['未知','Unknown'],
      'resume-pending':['待续跑','Pending resume'], 'resume-cancelled':['续跑已取消','Resume cancelled'],
      'resume-failed':['续跑失败','Resume failed'], resumed:['已续跑','Resumed'],
      resume:['续跑','Resume'], cancelled:['已取消','Cancelled'], concurrency:['并发受限','Concurrency limit'],
      stream:['断流','Interrupted stream'], timeout:['超时','Timeout'], transport:['连接异常','Connection error'],
      temporary:['临时服务异常','Temporary failure'], permanent:['不可重试','Not retryable'], model:['模型不可用','Model unavailable'],
      server:['服务异常','Server error'], fallback:['备用模型','Fallback'], here:['当前会话','This session'],
      off:['已关闭','Off'], loading:['正在读取','Loading'], now:['即将执行','Due'], seconds:['秒','s'],
    }
    const css = `
      .lsr-open,.lsr-panel button,.lsr-panel input{font:inherit;color:inherit;border-radius:8px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);padding:6px 10px}
      .lsr-open,.lsr-panel button{cursor:pointer}.lsr-open{background:none;border:0;font-size:12px;color:var(--dsw-alias-label-secondary);padding:3px 6px;white-space:nowrap}
      .lsr-open:hover,.lsr-panel button:hover{background:var(--dsw-alias-bg-layer-2)}
      dialog.lsr-panel{box-sizing:border-box;position:fixed;inset:0;margin:auto;width:min(470px,94vw);max-height:85dvh;overflow:auto;border-radius:16px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);padding:18px;font-size:13px;line-height:1.5;overscroll-behavior:contain}
      .lsr-panel::backdrop{background:color-mix(in srgb,var(--dsw-alias-label-primary) 16%,transparent)}
      .lsr-panel header,.lsr-panel label,.lsr-panel .lsr-row{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:8px 0;flex-wrap:wrap}
      .lsr-panel header{font-weight:600;font-size:17px;margin:0}.lsr-panel h3{font-size:13px;margin:16px 0 6px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px}
      .lsr-panel input[type=number]{width:80px}.lsr-panel input[type=text]{width:100%;box-sizing:border-box}.lsr-panel input[type=checkbox]{width:18px;height:18px;accent-color:var(--dsw-alias-brand-primary)}
      .lsr-panel progress{width:100%;height:5px;accent-color:var(--dsw-alias-brand-primary)}
      .lsr-panel .lsr-note,.lsr-panel time{color:var(--dsw-alias-label-secondary);font-size:12px}.lsr-panel .lsr-bad{color:var(--dsw-alias-state-error-primary)}
      .lsr-panel .lsr-action{color:var(--dsw-alias-brand-primary);font-weight:600}.lsr-panel button:disabled{opacity:.55;cursor:default}
      .lsr-panel .lsr-list{max-height:190px;overflow:auto;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
    `
    async function request(payload, signal) {
      const res = await fetch('/api/local-stream-recovery/v1', {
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
        for (const [i,lang] of ['zh','en'].entries()) {
          ctx.locale.register(ns, lang, Object.fromEntries(Object.entries(labels).map(([key,pair])=>[key,pair[i]])))
        }
        const t = ctx.locale.bind(ns)
        const subscribe = fn => ctx.locale.subscribe(fn)
        const locale = () => ctx.locale.getSnapshot()
        function Dock({sessionId}) {
          useSyncExternalStore(subscribe,locale)
          const dialog = useRef(null)
          const [open,setOpen] = useState(false)
          const [data,setData] = useState(null)
          const [changes,setChanges] = useState({})
          const [offline,setOffline] = useState(false)
          const [busy,setBusy] = useState(false)
          const [notice,setNotice] = useState('')
          const [confirm,setConfirm] = useState(false)
          const [now,setNow] = useState(Date.now)
          useEffect(()=>{
            if (!open || busy) return
            let timer
            const controller = new AbortController()
            async function refresh() {
              try {
                const value = await request(null, AbortSignal.any([controller.signal,AbortSignal.timeout(8000)]))
                if (controller.signal.aborted) return
                setData(value); setOffline(false)
              } catch { if (!controller.signal.aborted) setOffline(true) }
              if (!controller.signal.aborted) timer = setTimeout(refresh,2500)
            }
            refresh()
            const tick = setInterval(()=>setNow(Date.now()),1000)
            return ()=>{controller.abort(); clearTimeout(timer); clearInterval(tick)}
          },[open,busy])
          async function act(action) {
            if (busy) return
            setBusy(true); setNotice(''); setConfirm(false)
            try {
              const value = await request(action==='cancel'?{action}:{action,patch:changes},AbortSignal.timeout(30000))
              setData(value); setOffline(false)
              if (action==='update') setChanges({})
              setNotice(action==='cancel'?'cancelledAll':'saved')
            } catch { setNotice('error') }
            finally { setBusy(false) }
          }
          const s = {...data?.settings,...changes}
          const title = key => Object.hasOwn(labels,key)?t(key):String(key||'—')
          function input(key, type='checkbox', min, max) {
            const check = type==='checkbox'
            return h('label',null,t(key),h('input',{type,min,max,disabled:busy,
              ...(check?{checked:!!s[key],role:'switch','aria-checked':!!s[key]}:{value:s[key]??'',required:type==='number',placeholder:type==='text'?t('optional'):undefined}),
              onChange:e=>{
                const value = check?e.target.checked:type==='number' && e.target.value!==''?Number(e.target.value):e.target.value
                setChanges(prev=>({...prev,[key]:value}));setNotice('')
              }}))
          }
          function entries(items, pending) {
            return h('div',{className:'lsr-list'},items.length?items.map((row,i)=>{
              const left = Math.ceil((row.until-now)/1000)
              const id = String(row.sessionId??'')
              return h('div',{key:i,className:'lsr-row'},
                h('span',{title:id,className:'lsr-note'},id===sessionId?t('here'):id.slice(-8)),
                h('span',null,[row.kind,row.category].filter((v,j,a)=>v&&a.indexOf(v)===j).map(title).join(' · '),
                  /^[0-9a-f]{8}$/i.test(row.fingerprint)?' #'+row.fingerprint:''),
                pending?h('strong',{className:'lsr-action'},left>0?left+t('seconds'):t('now')):h('time',{title:new Date(row.time).toLocaleString()},new Date(row.time).toLocaleTimeString()))
            }):h('span',{className:'lsr-note'},t(pending?'idle':'empty')))
          }
          return h(React.Fragment,null,h('style',null,css),
            h('button',{type:'button',className:'lsr-open','aria-haspopup':'dialog',onClick:()=>{
              setData(null);setNow(Date.now());setOffline(false);setNotice('');setChanges({});setConfirm(false);setOpen(true);dialog.current.showModal()
            }},'↻ ',t('title')),
            h('dialog',{ref:dialog,className:'lsr-panel','aria-label':t('title'),onClose:()=>setOpen(false),onKeyDown:e=>e.stopPropagation()},
              h('header',null,t('title'),h('button',{type:'button','aria-label':t('close'),onClick:()=>dialog.current.close()},'×')),
              offline && h('div',{role:'alert',className:'lsr-bad'},t('unavailable')),
              (!data&&!offline||busy)&&h('progress',{'aria-label':t('loading')}),
              data&&h(React.Fragment,null,h('h3',null,t('waiting'),' · ',data.pending.length),entries(data.pending,true),
                data.pending.some(r=>r.kind==='resume'||r.kind==='resume-pending') && h('div',{className:'lsr-row'},
                  h('button',{type:'button',disabled:busy,onClick:()=>confirm?act('cancel'):setConfirm(true)},t(confirm?'confirm':'cancel')),
                  confirm&&h('button',{type:'button',onClick:()=>setConfirm(false)},t('back'))),
                h('h3',null,t('settings')),
                h('form',{onSubmit:e=>{e.preventDefault();e.stopPropagation();if(Object.keys(changes).length)act('update')}},
                  h('p',{className:'lsr-note'},t('policy')),input('enabled'),
                  input('autoResume'),input('resumeSeconds','number',10,300),input('fallbackModel','text'),
                  h('p',{className:'lsr-note'},t('note')),
                  h('div',{className:'lsr-row'},h('button',{type:'submit',className:'lsr-action',disabled:offline||busy||!Object.keys(changes).length},t('save')),
                    h('span',{role:'status',className:notice==='error'?'lsr-bad':'lsr-note'},notice&&t(notice)))),
                h('h3',null,t('activity')),entries(data.history,false))))
        }
        const name = 'conversation.composer.dock'
        ctx.slots.inject(name,()=>ctx.slots.register({name,id:ns,order:5},Dock))
      }
    }
  }
})
