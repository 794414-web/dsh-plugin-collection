import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function installedCatalog() {
  try {
    const root = process.env.DSH_INSTALL_DIR || join(process.resourcesPath, 'app.asar', 'dsh');
    const host = createRequire(join(root, 'package.json'));
    const adapter = createRequire(host.resolve('@deepseek-ai/dsh-llm-pi-ai'));
    const file = adapter.resolve('@earendil-works/pi-ai/providers/all', { conditions: new Set(['node', 'import']) });
    return (await import(pathToFileURL(file).href)).getBuiltinModels;
  } catch { return undefined; }
}

export function responsesDetector(ctx, catalog) {
  return ({ provider, model } = {}) => {
    try {
      if (!provider || !model) return false;
      const route = ctx.llm.listConfigurableProviders().find(row => row.provider === provider);
      if (!route || route.error || !ctx.llm.listProviders().some(row => row.id === provider)) return false;
      const settings = ctx.get('settings').describe({ redactSecrets: true });
      let profile = settings.find(row => row.ns === route.settingsNs)?.value;
      for (const key of route.settingsPath) {
        if (!profile || !Object.hasOwn(profile, key)) return false;
        profile = profile[key];
      }
      if (!profile || typeof profile !== 'object' || (!route.settingsPath.length && profile.provider !== provider)) return false;
      if (profile.api != null) return profile.api === 'openai-responses';
      if (route.declared !== false) return false;
      const models = catalog?.(provider);
      const exact = models?.find(entry => entry.id === model);
      return exact ? exact.api === 'openai-responses'
        : !!models?.length && models.every(entry => entry.api === 'openai-responses');
    } catch { return false; }
  };
}
