window.__ModuleLoader__.load({
  id: '@local/dsh-xingchi-codex',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState, useSyncExternalStore } = require('react');
    const namespace = 'local-xingchi-config';
    const labels = {
      enabled: ['启用来源标识适配', 'Enable attribution adapter'], providers: ['应用到以下模型接入', 'Apply to these providers'],
      scope: ['勾选不会改变模型或服务地址。只有发往 api.xingchiapi.com 指定推理接口的请求会生效。', 'Selection does not change the model or endpoint. Only matching inference requests to api.xingchiapi.com are affected.'],
      help: ['对当前配置的所有会话生效。保存将重载插件，建议在请求结束后操作。', 'Applies to all sessions in this profile. Saving reloads the plugin. Wait for active requests to finish first.'],
      missing: ['至少选择一个接入，或关闭适配。', 'Select a provider or disable the adapter.'], unavailable: ['当前不可用', 'Unavailable'],
      reload: ['重新读取', 'Reload'], save: ['保存设置', 'Save settings'], undo: ['撤销修改', 'Discard edits'], working: ['正在处理…', 'Working…'],
      saved: ['已保存并重新读取', 'Saved and verified'], unsaved: ['修改尚未保存', 'Unsaved changes'],
      denied: ['仅配置所有者可访问。', 'Only the profile owner can access settings.'], readonly: ['当前配置只读。', 'This profile is read-only.'],
      conflict: ['配置已变化或写入被拒绝，请重新读取。', 'Settings changed or the write was rejected. Reload and check.'],
      failed: ['无法确认设置，请检查插件连接后重新读取。', 'Could not verify settings. Check the connection and reload.'],
    };
    const css = `
      .xc-prefs{color:var(--dsw-alias-label-primary);font-size:14px;line-height:1.55;min-width:0;overflow-wrap:anywhere}
      .xc-prefs .xc-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(185px,100%),1fr));gap:2px 12px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);padding:8px 12px;max-height:280px;overflow:auto}
      .xc-prefs .xc-line,.xc-prefs label{display:flex;align-items:center;gap:9px;min-height:34px}
      .xc-prefs .xc-line{flex-wrap:wrap;margin:10px 0}.xc-prefs .xc-head{justify-content:space-between}
      .xc-prefs label{cursor:pointer}.xc-prefs input{width:16px;height:16px;accent-color:var(--dsw-alias-brand-primary);margin:0;flex:none}
      .xc-prefs p,.xc-prefs [role=status]{color:var(--dsw-alias-label-secondary);font-size:12px;margin:6px 0 12px}
      .xc-prefs button{cursor:pointer;font:inherit;color:inherit;padding:5px 10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);border-radius:8px}
      .xc-prefs button:enabled:hover{background:var(--dsw-alias-bg-layer-2)}.xc-prefs button:disabled{opacity:.5;cursor:default}
      .xc-prefs button[type=submit]{color:var(--dsw-alias-brand-primary);border-color:currentColor;font-weight:600}
      .xc-prefs [role=alert]{color:var(--dsw-alias-state-error-primary)}.xc-prefs progress{width:100%;height:4px;accent-color:var(--dsw-alias-brand-primary)}
      @media(pointer:coarse){.xc-prefs label,.xc-prefs button{min-height:44px}}
    `;
    async function request(signal, change) {
      const response = await fetch('/api/local-xingchi/settings', {
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]), mode: 'same-origin', cache: 'no-store', credentials: 'same-origin', redirect: 'error',
        ...(change && { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Config': '1' }, body: JSON.stringify(change) }),
      });
      if (!response.ok) throw Error([401, 403].includes(response.status) ? 'denied' : response.status === 409 ? 'conflict' : 'failed');
      return response.json();
    }
    return { inject: ['slots', 'locale'], apply(ctx) {
      const dict = i => Object.fromEntries(Object.entries(labels).map(([key, pair]) => [key, pair[i]]));
      ctx.effect(() => ctx.locale.register(namespace, { zh: dict(0), en: dict(1) }));
      const t = ctx.locale.bind(namespace);
      const subscribe = fn => ctx.locale.subscribe(fn), locale = () => ctx.locale.getSnapshot();
      function Page() {
        useSyncExternalStore(subscribe, locale);
        const [data, setData] = useState(null), [draft, setDraft] = useState(null);
        const [busy, setBusy] = useState(true), [notice, setNotice] = useState('');
        const lifetime = useRef(null);
        const patch = {};
        if (draft && draft.enabled !== data.settings.enabled) patch.enabled = draft.enabled;
        if (draft && (draft.providers.length !== data.settings.providers.length || draft.providers.some(id => !data.settings.providers.includes(id)))) patch.providers = draft.providers;
        const dirty = Object.keys(patch).length > 0;
        const invalid = draft?.enabled && !draft.providers.length;
        async function sync(save = false) {
          const { signal } = lifetime.current;
          setBusy(true); setNotice('');
          try {
            if (save) await request(signal, { revision: data.revision, patch });
            const result = await request(signal);
            if (!Array.isArray(result.settings?.providers) || !Array.isArray(result.providers)) throw Error('failed');
            if (save && Object.keys(patch).some(key => JSON.stringify(result.settings[key]) !== JSON.stringify(patch[key]))) throw Error('conflict');
            setData(result); setDraft(result.settings); setNotice(save ? 'saved' : '');
          } catch (e) {
            if (signal.aborted) return;
            if (e.message === 'denied') { setData(null); setDraft(null); }
            setNotice(['denied', 'conflict'].includes(e.message) ? e.message : 'failed');
          } finally { if (!signal.aborted) setBusy(false); }
        }
        useEffect(() => {
          const controller = lifetime.current = new AbortController();
          sync(); return () => controller.abort();
        }, []);
        function change(value) { setDraft({ ...draft, ...value }); setNotice(''); }
        const items = new Map(data?.providers.map(({ id, name }) => [id, name && id !== name ? `${name} · ${id}` : id]));
        for (const id of data?.settings.providers || []) if (!items.has(id)) items.set(id, `${id} · ${t('unavailable')}`);
        const disabled = busy || !data?.editable;
        return h('form', { className: 'xc-prefs', onSubmit(e) {
          e.preventDefault(); e.stopPropagation(); if (!disabled && dirty && !invalid) sync(true);
        } }, h('style', null, css),
          h('div', { className: 'xc-line xc-head' }, draft && h('label', null,
            h('input', { type: 'checkbox', role: 'switch', 'aria-checked': draft.enabled, checked: draft.enabled, disabled, onChange: e => change({ enabled: e.target.checked }) }), t('enabled')),
            h('button', { type: 'button', disabled: busy || dirty, onClick: () => sync() }, t('reload'))),
          busy && h('progress', { 'aria-label': t('working') }),
          notice && notice !== 'saved' && h('div', { role: 'alert' }, t(notice)),
          draft && h('div', null, !data.editable && h('p', null, t('readonly')),
            h('strong', null, t('providers')), h('p', null, t('scope')),
            h('div', { className: 'xc-list', role: 'group', 'aria-label': t('providers') }, [...items].map(([id, label]) =>
              h('label', { key: id }, h('input', { type: 'checkbox', checked: draft.providers.includes(id), disabled, onChange: e =>
                change({ providers: e.target.checked ? [...draft.providers, id] : draft.providers.filter(v => v !== id) }) }), h('span', null, label)))),
            h('p', null, t('help')), invalid && h('div', { role: 'alert' }, t('missing')),
            h('div', { className: 'xc-line' }, h('button', { type: 'submit', disabled: disabled || !dirty || invalid }, t('save')),
              h('button', { type: 'button', disabled: busy || !dirty, onClick: () => { setDraft(data.settings); setNotice(''); } }, t('undo')),
              h('span', { role: 'status' }, notice === 'saved' ? t('saved') : dirty ? t('unsaved') : ''))));
      }
      const name = 'plugins.bundle.config';
      ctx.slots.inject(name, () => ctx.slots.register({ name, key: '@local/dsh-xingchi-codex' }, ({ view }) => view === 'page' ? h(Page) : null));
    } };
  },
});
