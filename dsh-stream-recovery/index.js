import {classify, installRecovery, validate} from './recovery.js'
import {installResume} from './resume.js'
import {installBridge} from './bridge.js'

export const name = 'local-stream-recovery'
export const inject = ['agents','llm']

export function apply(ctx,config={}) {
  let policy=validate(config)
  const history=[],pending=new Map()
  const settings=()=>policy
  function record({sessionId,kind,category,fingerprint,retry}) {
    history.unshift({sessionId,kind,category,time:Date.now(),fingerprint,retry})
    if (history.length>100) history.pop()
  }
  const snapshot=()=>({settings:policy,pending:[...pending.values()],history:history.slice()})
  async function update(patch) {
    if (!patch || typeof patch!=='object' || Array.isArray(patch)) throw Error('Invalid settings')
    const editor=ctx.get('configEditor'), entry=ctx.fiber.entry
    if (!entry || !editor) throw Error('Configuration cannot be saved in this profile')
    const next=validate({...policy,...patch})
    await editor.edit(entry,current=>{
      const {delaysSeconds,maxRetries,spacingSeconds,...stored}=current
      return {...stored,...next}
    })
    policy=next
    return snapshot()
  }
  const shared={classify,settings,record,pending}
  installRecovery(ctx,shared)
  const cancel=policy.enabled ? installResume(ctx,shared) : ()=>0
  ctx.inject(['webServer'], c=>{installBridge(c,{snapshot,update,cancel})})
}
