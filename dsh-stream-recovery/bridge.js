// Use the existing authenticated DSH HTTP carrier; never bind a second port.
// The old v1 handler could outlive its plugin until Host restart. Never
// send new settings or cancellation requests to that stale instance.
const path = '/api/local-stream-recovery/v2'
const fields = ['enabled', 'maxRetries', 'autoResume', 'resumeSeconds', 'fallbackModel']

export function installBridge(ctx, {snapshot, update, cancel}) {
  let busy = false
  return ctx.webServer.register({kind: 'exact', path, auth: 'required', async handler(req, res, peer) {
    function send(status, data = {}) {
      if (res.destroyed || res.writableEnded) return
      res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})
      res.end(JSON.stringify(data))
    }
    if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted) return send(403)
    if (req.method === 'GET') return send(200, snapshot())
    if (req.method !== 'POST') return send(405)
    // Require a same-origin fetch, not a link, form or cross-site embed.
    if (req.headers['x-stream-recovery'] !== '1' || req.headers['content-type'] !== 'application/json' ||
        (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) return send(403)
    let input
    try {
      const parts = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 4096) return send(413)
        parts.push(chunk)
      }
      input = JSON.parse(Buffer.concat(parts).toString('utf8'))
    } catch { return send(400) }
    if (peer.signal?.aborted || req.aborted) return send(403)
    if (busy) return send(409)
    busy = true
    try {
      if (input?.action === 'cancel') {
        // Compare and cancel in the same tick. Never apply an old confirmation
        // to a replacement job, even if it belongs to the same session.
        if (!input.resumeVersion || input.resumeVersion !== snapshot().resumeVersion) return send(409)
        await cancel()
        return send(200, snapshot())
      }
      const patch = input?.patch
      if (input?.action !== 'update' || !patch || typeof patch !== 'object' || Array.isArray(patch) ||
          !Object.keys(patch).length || Object.keys(patch).some(key => !fields.includes(key))) return send(400)
      // Validation and persistence belong to the shared host operation.
      const result = await update(patch)
      return send(200, result ?? snapshot())
    } catch { return send(422) }
    finally { busy = false }
  }})
}
