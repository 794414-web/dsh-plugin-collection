import {classify, installRecovery, validate} from './recovery.js'
import {installResume} from './resume.js'
import {installBridge} from './bridge.js'
import {randomUUID} from 'node:crypto'
import manifest from './package.json' with {type:'json'}

export const name = 'local-stream-recovery'
export const inject = ['agents','llm']

export function apply(ctx,config={}) {
  let policy=validate(config)
  const history=[],pending=new Map()
  const settings=()=>policy
  function record({sessionId,kind,category,fingerprint,retry,maxRetries,status,compactionId}) {
    history.unshift({sessionId,kind,category,time:Date.now(),fingerprint,retry,maxRetries,status,compactionId})
    if (history.length>100) history.pop()
  }
  let resumeVersion=randomUUID()
  const snapshot=()=>({version:manifest.version,settings:policy,resumeVersion,pending:[...pending.values()],history:history.slice()})
  async function update(patch) {
    if (!patch || typeof patch!=='object' || Array.isArray(patch)) throw Error('Invalid settings')
    const editor=ctx.get('configEditor'), entry=ctx.fiber.entry
    if (!entry || !editor) throw Error('Configuration cannot be saved in this profile')
    let next=validate({...policy,...patch})
    await editor.edit(entry,current=>{
      // Don't overwrite a newer limit while saving an unrelated setting.
      next=validate({...policy,...current,...patch})
      return next
    })
    policy=next
    return snapshot()
  }
  const shared={classify,settings,record,pending,cancelledTurns:new WeakMap(),onResumeChange:()=>{resumeVersion=randomUUID()}}
  installRecovery(ctx,shared)
  const cancel=policy.enabled ? installResume(ctx,shared) : ()=>0
  ctx.inject(['webServer'], c=>{
    c.effect(()=>installBridge(c,{snapshot,update,cancel}))
  })
}
