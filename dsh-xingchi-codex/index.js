import { AsyncLocalStorage } from 'node:async_hooks';
import { configPage } from './config-page.js';
import { cleanHeaders, cleanBody, isInferenceURL, CODEX_USER_AGENT } from './privacy.js';

export { CODEX_USER_AGENT };
export const name = 'xingchi-codex';
export const inject = ['llm'];

// The public header hook runs before DSH attribution and SDK headers.
const scope = new AsyncLocalStorage();

export function installBoundary(target = globalThis) {
  const previous = target.fetch;
  let active = true;
  async function boundary(input, init) {
    const state = scope.getStore();
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (!active || !state?.active || !isInferenceURL(url) || method.toUpperCase() !== 'POST') {
      return Reflect.apply(previous, target, [input, init]);
    }
    const headers = cleanHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    // Never buffer caller-owned streaming/Request bodies to remove metadata.
    const body = typeof init?.body === 'string' && /\bapplication\/json\b/i.test(headers.get('content-type') ?? '')
      ? cleanBody(init.body) : init?.body;
    if (body !== init?.body) headers.delete('content-length');
    return Reflect.apply(previous, target, [input, { ...init, headers, ...(body === undefined ? {} : { body }) }]);
  }
  target.fetch = boundary;
  return () => {
    active = false;
    // Do not undo another plugin's wrapper. Disposed wrappers pass through.
    if (target.fetch === boundary) target.fetch = previous;
  };
}

export async function* scopedStream(state, next) {
  const iterator = scope.run(state, () => next()[Symbol.asyncIterator]());
  let finished = false;
  try {
    while (true) {
      const item = await scope.run(state, () => iterator.next());
      if (item.done) { finished = true; return; }
      yield item.value;
    }
  } finally {
    if (!finished && iterator.return) await scope.run(state, () => iterator.return());
  }
}

export function apply(ctx, config) {
  const settings = { enabled: config?.enabled === true, providers: Array.isArray(config?.providers) ? [...config.providers] : [] };
  const routes = () => ctx.llm.listProviders().map(({ id, name }) => ({ id, name: name || id }));
  configPage(ctx, {
    path: '/api/local-xingchi/settings', settings, describe: () => ({ providers: routes() }),
    validate({ enabled, providers }) {
      const allowed = new Set([...settings.providers, ...routes().map(p => p.id)]);
      if (typeof enabled !== 'boolean' || !Array.isArray(providers) || (enabled && !providers.length) ||
          providers.length > 512 || new Set(providers).size !== providers.length ||
          providers.some(id => typeof id !== 'string' || !allowed.has(id))) throw Error('Invalid scope');
    },
  });
  if (!config?.enabled || !Array.isArray(config.providers)) return;
  const providers = new Set(config.providers);
  const state = { active: true };
  ctx.effect(() => {
    const release = installBoundary();
    return () => { state.active = false; release(); };
  });
  ctx.on('llm/stream', (options, next) => {
    return scopedStream(providers.has(options.provider) ? state : { active: false }, next);
  });
}
