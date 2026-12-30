window.__ModuleLoader__.load({
  id: '@local/dsh-session-relay',
  factory(require) {
    const { createElement: h, useState, useEffect, useRef, useSyncExternalStore } = require('react');
    const ns = 'local-session-relay-settings';
    const labels = {
      scope: ['应用范围', 'Scope'], enabled: ['启用会话接力', 'Enable session relay'],
      scopeNote: ['会话分组和模型接入都匹配时，才自动压缩和轮换。不会改变 DSH 自带的压缩策略。', 'Automatic compaction and rotation require both filters to match. DSH’s own compaction policy is unchanged.'],
      workspace: ['会话分组', 'Session groups'], provider: ['模型接入', 'Model providers'],
      ungrouped: ['未分组', 'Ungrouped'], all: ['全部', 'All'], chosen: ['仅选中项', 'Selected only'],
      unavailable: ['当前不可用', 'Unavailable'], noGroups: ['无法读取分组，已限制的分组不会自动放开。', 'Groups unavailable. Restrictions stay in place.'],
      empty: ['暂无可选项', 'No options available'], reload: ['重新读取', 'Reload'],
      compactHistory: ['自动压缩历史', 'Compact history automatically'],
      threshold: ['压缩与轮换阈值', 'Compaction and rotation thresholds'],
      target: ['编辑策略', 'Edit policy'], global: ['默认策略', 'Default policy'],
      independent: ['单独设置阈值', 'Custom thresholds'], custom: ['已单独设置', 'Custom'],
      inherit: ['未单独设置的分组沿用默认值。两项都单独设置时，会话分组优先。', 'Groups inherit defaults unless customized. A session group override takes priority over a provider override.'],
      triggers: ['任一压缩阈值达到后，在下一模型步骤前处理。', 'Any compaction threshold triggers a check before the next model step.'],
      compactAfterTurns: ['每隔多少轮压缩', 'Compact every N turns'],
      turnsHint: ['0 关闭。每个有模型回复的已结束轮次计一次，压缩后重新计数。', '0 disables this trigger. Completed turns with a reply count once. Resets on compaction.'],
      compactAfter: ['模型回复条数', 'Assistant replies'], replyHint: ['包含工具步骤，一轮可能有多条回复。', 'Includes tool steps. One turn may have many replies.'],
      compactAfterTokens: ['上下文 token 数', 'Context tokens'], tokensHint: ['按当前可见历史估算，不是累计用量。', 'Estimated visible history, not total usage.'],
      retainAssistants: ['尽量保留最近回复', 'Recent replies to keep'], retainHint: ['须小于回复阈值。轮数或 token 先触发时可能少保留。', 'Below the reply threshold. Turn or token pressure can shorten the retained tail.'],
      rotateAfter: ['每个上游标识的请求上限', 'Requests per upstream ID'], rotateHint: ['仅 OpenAI Responses。含重试和标题等请求，达到上限后下次换新标识。', 'OpenAI Responses only. Includes retries and titles. The next request uses a fresh ID.'],
      rotateOnCompact: ['自动压缩后也新建上游标识', 'Also renew upstream ID after automatic compaction'],
      rotateNote: ['仅在本插件自动压缩成功后生效。保留当前 DSH 对话，不新建聊天。', 'Only after this plugin compacts successfully. Keeps the same DSH chat.'],
      localProviders: ['本地交接接入', 'Local handoff providers'],
      localNote: ['勾选的范围内接入在本地生成摘要。其他接入按 DSH 配置处理，可能发送历史并产生费用。', 'Selected in-scope providers summarize locally. Others follow DSH settings and may send history and incur charges.'],
      general: ['全局选项', 'Global options'], generalNote: ['以下选项不按分组过滤。请先暂停进行中的验收或长跑目标。', 'These options apply across groups. Pause active reviews or long-running goals first.'],
      taskMemory: ['任务记忆与逐项验收', 'Task memory and review'], logRotations: ['记录压缩与轮换日志', 'Log compaction and rotation'],
      minStepsPerRound: ['自动目标轮最低步数', 'Minimum steps per automatic goal turn'], stepHint: ['0 或 1 不追加。额外步骤可能增加费用，不影响普通聊天。', '0 or 1 disables extra steps. Extra steps may cost more. Ordinary chat is unaffected.'],
      missing: ['请至少选一个分组或接入，或改选「全部」。', 'Select at least one entry for each filter or choose All.'],
      badTail: ['保留回复数必须小于模型回复条数阈值。', 'Keep fewer replies than the reply threshold.'],
      invalid: ['请输入范围内的整数', 'Enter an integer in range'],
      save: ['保存设置', 'Save settings'], reset: ['恢复默认', 'Restore defaults'], undo: ['撤销修改', 'Discard edits'],
      saving: ['正在处理…', 'Working…'], saved: ['已保存并重新读取', 'Saved and verified'], unsaved: ['修改尚未保存', 'Unsaved changes'],
      reloadNote: ['保存会重载插件，可能中断正在执行的请求。建议空闲时保存。', 'Saving reloads the plugin and may interrupt requests. Save when idle.'],
      readonly: ['当前配置只读，未提供配置编辑器。', 'Read-only profile. No configuration editor is available.'],
      denied: ['仅配置所有者可查看或更改设置。', 'Only the profile owner can access settings.'],
      conflict: ['设置已变化或写入被拒绝，请重新读取后核对。', 'Settings changed or the write was rejected. Reload and check.'],
      error: ['无法确认设置，请检查插件连接后重新读取。', 'Could not verify settings. Check the connection and reload.'],
      discard: ['重新读取会丢弃未保存的修改，继续吗？', 'Discard unsaved edits and reload?'],
    };
    const css = `
      .relay-prefs{font-size:13px;line-height:1.55;color:var(--dsw-alias-label-primary);min-width:0;overflow-wrap:anywhere}
      .relay-prefs fieldset{min-width:0;margin:0;padding:0;border:0}
      .relay-prefs section{border-top:1px solid var(--dsw-alias-border-l1);margin-top:18px;padding-top:18px}
      .relay-prefs .rp-line,.relay-prefs .rp-actions,.relay-prefs .rp-check{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
      .relay-prefs .rp-line{justify-content:space-between;margin:10px 0;gap:6px 16px}
      .relay-prefs .rp-heading{font-size:15px;font-weight:600;margin:0 0 6px}
      .relay-prefs .rp-note{display:block;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.55;margin:4px 0}
      .relay-prefs .rp-check{cursor:pointer;min-height:30px;flex-wrap:nowrap}
      .relay-prefs .rp-copy{flex:1 1 180px}.relay-prefs .rp-list{display:grid;gap:1px 12px;grid-template-columns:repeat(auto-fit,minmax(min(160px,100%),1fr));max-height:190px;overflow:auto;padding:4px 10px;border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
      .relay-prefs :is(button,select,input[type=number]){font:inherit;color:inherit;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:5px 9px;min-height:32px;box-sizing:border-box;max-width:100%}
      .relay-prefs input[type=number]{width:122px;font-variant-numeric:tabular-nums}
      .relay-prefs input[type=checkbox]{margin:0;flex:none;width:16px;height:16px;accent-color:var(--dsw-alias-brand-primary)}
      .relay-prefs :is(select,button,input[type=checkbox]){cursor:pointer}.relay-prefs select{max-width:min(100%,320px)}
      .relay-prefs :disabled{opacity:.55;cursor:default}.relay-prefs button:hover:enabled{background:var(--dsw-alias-bg-layer-2)}
      .relay-prefs .rp-save{color:var(--dsw-alias-brand-primary);font-weight:600;border-color:currentColor}
      .relay-prefs [role=alert]{color:var(--dsw-alias-state-error-primary);margin:6px 0}.relay-prefs .rp-saved{color:var(--dsw-alias-state-success-primary)}
      .relay-prefs .rp-footer{position:sticky;bottom:0;background:var(--dsw-alias-bg-base);padding:10px 0;border-top:1px solid var(--dsw-alias-border-l1);margin-top:16px}
      .relay-prefs progress{accent-color:var(--dsw-alias-brand-primary);width:100%;height:4px}
      .relay-prefs :focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
      @media(pointer:coarse){.relay-prefs :is(select,button,input[type=number],.rp-check){min-height:44px}.relay-prefs :is(select,input[type=number]){font-size:16px}}
    `;
    async function request(signal, change) {
      const response = await fetch('/api/local-session-relay/settings', {
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]), credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
        ...(change && { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Config': '1' }, body: JSON.stringify(change) }),
      });
      if (!response.ok) throw Error([401, 403].includes(response.status) ? 'denied' : response.status === 409 ? 'conflict' : 'error');
      return response.json();
    }
    return { inject: ['slots', 'locale'], apply(ctx) {
      const dict = i => Object.fromEntries(Object.entries(labels).map(([k, pair]) => [k, pair[i]]));
      ctx.effect(() => ctx.locale.register(ns, { zh: dict(0), en: dict(1) }));
      const t = ctx.locale.bind(ns);
      const subscribe = fn => ctx.locale.subscribe(fn), locale = () => ctx.locale.getSnapshot();
      function Page() {
        useSyncExternalStore(subscribe, locale);
        const [data, setData] = useState(null), [draft, setDraft] = useState(null);
        const [busy, setBusy] = useState(true), [notice, setNotice] = useState('');
        const [target, setTarget] = useState('');
        const lifetime = useRef(null);
        const patch = draft ? Object.fromEntries(Object.entries(draft).filter(([key, v]) => JSON.stringify(v) !== JSON.stringify(data.settings[key]))) : {};
        const dirty = Object.keys(patch).length > 0;
        async function sync(save = false) {
          if (!save && dirty && !window.confirm(t('discard'))) return;
          const { signal } = lifetime.current;
          setBusy(true); setNotice('');
          try {
            if (save) await request(signal, { revision: data.revision, patch });
            const result = await request(signal);
            if (!result.settings || !result.limits || !Array.isArray(result.providers)) throw Error('error');
            if (save && Object.keys(patch).some(key => JSON.stringify(result.settings[key]) !== JSON.stringify(patch[key]))) throw Error('conflict');
            setData(result); setDraft(result.settings); if (!save) setTarget('');
            setNotice(save ? 'saved' : '');
          } catch (e) {
            if (signal.aborted) return;
            if (e.message === 'denied') { setData(null); setDraft(null); }
            setNotice(['denied', 'conflict'].includes(e.message) ? e.message : 'error');
          } finally { if (!signal.aborted) setBusy(false); }
        }
        useEffect(() => {
          const controller = lifetime.current = new AbortController();
          sync(); return () => controller.abort();
        }, []);
        const button = (key, onClick, disabled = false) => h('button', { type: 'button', disabled: busy || disabled, onClick }, t(key));
        const note = text => h('span', { className: 'rp-note' }, text);
        const progress = busy && h('progress', { 'aria-label': t('saving') });
        const error = notice && notice !== 'saved' && h('div', { role: 'alert' }, t(notice));
        if (!draft) return h('div', { className: 'relay-prefs' }, h('style', null, css), progress, error, !busy && button('reload', () => sync()));
        function change(values) { setDraft(prev => ({ ...prev, ...values })); setNotice(''); }
        function options(rows, ids) {
          const result = new Map(rows.map(r => [r.id, r.name && r.name !== r.id ? `${r.name} · ${r.id}` : r.id]));
          for (const id of ids) if (!result.has(id)) result.set(id, `${id} · ${t('unavailable')}`);
          return [...result].map(([id, name]) => ({ id, name }));
        }
        const forKind = kind => draft.rules.filter(r => r.kind === kind).map(r => r.id);
        const groups = options(data.workspaces || [], [...draft.workspaceIds, ...forKind('workspace')]);
        const ungrouped = groups.find(r => r.id === '@ungrouped');
        if (ungrouped) ungrouped.name = t('ungrouped');
        else if (data.workspaces) groups.push({ id: '@ungrouped', name: t('ungrouped') });
        for (const row of data.workspaces || []) {
          if (data.workspaces.filter(r => r.name === row.name).length === 1) groups.find(r => r.id === row.id).name = row.name;
        }
        const providers = options(data.providers, [...draft.providerIds, ...draft.localProviders, ...forKind('provider')]);
        const keyOf = r => `${r.kind}:${r.id}`;
        const targets = [...groups.map(r => ({ ...r, kind: 'workspace' })), ...providers.map(r => ({ ...r, kind: 'provider' }))];
        const chosen = targets.find(row => keyOf(row) === target);
        const rule = draft.rules.find(row => keyOf(row) === target);
        const fields = Object.keys(data.limits);
        const validate = values => {
          for (const key of fields) {
            const [lo, hi] = data.limits[key];
            if (!Number.isInteger(values[key]) || values[key] < lo || values[key] > hi) return `${t(key)}：${t('invalid')} (${lo}–${hi})`;
          }
          return values.retainAssistants >= values.compactAfter ? t('badTail') : '';
        };
        let problem = validate(draft);
        for (const row of draft.rules) {
          const reason = validate(row);
          if (!problem && reason) problem = `${targets.find(item => keyOf(item) === keyOf(row))?.name || row.id} · ${reason}`;
        }
        if (!draft.allWorkspaces && !draft.workspaceIds.length || !draft.allProviders && !draft.providerIds.length) problem = t('missing');
        if (!Number.isInteger(draft.minStepsPerRound) || draft.minStepsPerRound < 0 || draft.minStepsPerRound > 60) problem = `${t('minStepsPerRound')} · ${t('invalid')} (0–60)`;
        function check(key, value = draft[key], update = checked => change({ [key]: checked })) {
          return h('label', { className: 'rp-check' }, h('input', { type: 'checkbox', role: 'switch', 'aria-checked': value, checked: value, onChange: e => update(e.target.checked) }), t(key));
        }
        function checklist(items, key, title) {
          return h('div', { className: 'rp-list', role: 'group', 'aria-label': t(title) }, items.length ? items.map(({ id, name }) =>
            h('label', { className: 'rp-check', key: id }, h('input', { type: 'checkbox', checked: draft[key].includes(id), onChange: e => change({ [key]: e.target.checked ? [...draft[key], id] : draft[key].filter(v => v !== id) }) }), h('span', null, name))) : note(t('empty')));
        }
        function filter(kind, items, all, key) {
          return h('div', null, h('label', { className: 'rp-line' }, t(kind), h('select', { value: draft[all] ? 'all' : 'chosen', onChange: e => change({ [all]: e.target.value === 'all' }) },
            ...['all', 'chosen'].map(v => h('option', { key: v, value: v }, t(v))))), !draft[all] && checklist(items, key, kind));
        }
        function number(key, hint) {
          const global = key === 'minStepsPerRound';
          const [min, max] = global ? [0, 60] : data.limits[key];
          const value = (global ? draft : rule || draft)[key];
          return h('label', { className: 'rp-line' }, h('span', { className: 'rp-copy' }, t(key), note(`${min.toLocaleString()}–${max.toLocaleString()} · ${t(hint)}`)),
            h('input', { type: 'number', min, max, required: true, step: 1, value, 'aria-label': t(key), disabled: !global && !!chosen && !rule, onChange: e => {
              const next = e.target.value === '' ? '' : Number(e.target.value);
              if (global || !rule) change({ [key]: next });
              else change({ rules: draft.rules.map(row => row === rule ? { ...row, [key]: next } : row) });
            } }));
        }
        const heading = key => h('div', { className: 'rp-heading' }, t(key));
        return h('form', { className: 'relay-prefs', onSubmit: e => { e.preventDefault(); e.stopPropagation(); if (dirty && !busy && !problem && data.editable) sync(true); } },
          h('style', null, css), h('div', { className: 'rp-line' }, heading('scope'), button('reload', () => sync())),
          !data.editable && note(t('readonly')),
          h('fieldset', { disabled: busy || !data.editable }, check('enabled'), note(t('scopeNote')),
            filter('workspace', groups, 'allWorkspaces', 'workspaceIds'), !data.workspaces && note(t('noGroups')),
            filter('provider', providers, 'allProviders', 'providerIds'),
            h('section', null, heading('threshold'), check('compactHistory'),
              h('label', { className: 'rp-line' }, t('target'), h('select', { value: target, onChange: e => setTarget(e.target.value) },
                h('option', { value: '' }, t('global')), ...['workspace', 'provider'].map(kind => h('optgroup', { label: t(kind), key: kind },
                  targets.filter(item => item.kind === kind).map(item => h('option', { key: keyOf(item), value: keyOf(item) }, item.name, draft.rules.some(r => keyOf(r) === keyOf(item)) ? ` · ${t('custom')}` : '')))))),
              chosen && check('independent', !!rule, on => change({ rules: on ? [...draft.rules, { kind: chosen.kind, id: chosen.id, ...Object.fromEntries(fields.map(k => [k, draft[k]])) }] : draft.rules.filter(row => row !== rule) })),
              note(t('inherit')), note(t('triggers')), number('compactAfterTurns', 'turnsHint'), number('compactAfterTokens', 'tokensHint'),
              number('compactAfter', 'replyHint'), number('retainAssistants', 'retainHint'), number('rotateAfter', 'rotateHint'),
              check('rotateOnCompact'), note(t('rotateNote'))),
            h('section', null, heading('localProviders'), note(t('localNote')), checklist(providers, 'localProviders', 'localProviders')),
            h('section', null, heading('general'), note(t('generalNote')), check('taskMemory'), number('minStepsPerRound', 'stepHint'), check('logRotations'))),
          note(t('reloadNote')), h('div', { className: 'rp-footer' }, progress, error, problem && h('div', { role: 'alert' }, problem),
            h('div', { className: 'rp-actions' }, h('button', { className: 'rp-save', type: 'submit', disabled: busy || !dirty || !!problem || !data.editable }, t('save')),
              button('undo', () => { setDraft(data.settings); setTarget(''); setNotice(''); }, !dirty),
              button('reset', () => { setDraft(data.defaults); setTarget(''); setNotice(''); }, !data.editable),
              h('span', { role: 'status', className: notice === 'saved' ? 'rp-saved' : 'rp-note' }, notice === 'saved' ? t('saved') : dirty ? t('unsaved') : ''))));
      }
      const name = 'plugins.bundle.config';
      ctx.slots.inject(name, () => ctx.slots.register({ name, key: '@local/dsh-session-relay' },
        ({ view }) => view === 'page' ? h(Page) : null));
    } };
  },
});
