import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

// Ordinary (non-volatile) Cordis fields restart their owner on change. One
// revision per activation prevents a second open tab overwriting that change.
export function configPage(ctx, { path, settings, describe, validate }) {
  const entry = ctx.fiber?.entry;
  let revision = randomUUID();
  let writing = false;
  const snapshot = () => ({ ...describe(), revision, settings, editable: !!(entry && ctx.get('configEditor')) });
  async function update(input) {
    const editor = ctx.get('configEditor');
    if (!entry || !editor) return 503;
    if (writing || input?.revision !== revision) return 409;
    const patch = input?.patch;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length ||
        Object.keys(patch).some(key => !Object.hasOwn(settings, key))) return 400;
    try { validate({ ...settings, ...patch }); } catch { return 422; }
    writing = true;
    try {
      await editor.edit(entry, current => {
        for (const key of Object.keys(patch)) {
          if (Object.hasOwn(current, key) && !isDeepStrictEqual(current[key], settings[key])) {
            throw new Error('Configuration changed or is expression-backed');
          }
        }
        return { ...current, ...patch };
      });
      revision = randomUUID();
      return 200;
    } catch { return 409; }
    finally { writing = false; }
  }
  // Only the profile owner can authorize a change to global processing scope.
  ctx.inject?.(['webServer'], child => {
    child.effect(() => child.webServer.register({ kind: 'exact', path, auth: 'required', async handler(req, res, peer) {
      function send(code, data = {}) {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end(JSON.stringify(data));
      }
      if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted) return send(403);
      if (req.method === 'GET') return send(200, snapshot());
      if (req.method !== 'POST') return send(405);
      if (req.headers['content-type'] !== 'application/json' || req.headers['x-dsh-config'] !== '1' ||
          (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) return send(403);
      let input;
      try {
        const chunks = [];
        let size = 0;
        for await (const part of req) {
          size += part.length;
          if (size > 262144) return send(413);
          chunks.push(part);
        }
        input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch { return send(400); }
      if (peer.signal?.aborted || req.aborted) return send(403);
      return send(await update(input));
    } }));
  });
  return { snapshot, update };
}
