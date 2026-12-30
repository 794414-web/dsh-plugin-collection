window.__ModuleLoader__.load({
  id: '@local/qq-safe-recovery',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState } = React;

    const NS = 'local.qqSafeRecovery';
    const fallback = {
      button: '安全检查',
      title: 'QQ 安全恢复',
      noFindings: '未发现常见密钥格式。服务端仍可能按内容策略拦截。',
      findings: '发现可能的敏感凭据格式。先脱敏，再在新会话中继续。',
      redact: '脱敏草稿',
      newSession: '新建安全会话',
      clear: '清空当前草稿',
      note: '此插件不会绕过服务端安全策略，也不会自动发送内容。',
      redacted: '已替换常见凭据格式。请确认内容后再发送。',
      opened: '已打开新会话，并带入脱敏草稿；请检查后手动发送。',
      openedBlank: '已打开空白新会话。请删除高风险内容后重新描述需求。',
      unavailable: '当前输入不可编辑，请等待本轮结束。',
      unavailableWorkspace: '无法调用新会话操作，请使用侧边栏的新建会话。',
      cleared: '已清空当前草稿。',
    };

    const SECRET_RULES = [
      { label: 'private key', pattern: /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, replace: '[已脱敏私钥]' },
      { label: 'bearer token', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, replace: 'Bearer [已脱敏令牌]' },
      { label: 'OpenAI-style key', pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replace: '[已脱敏 API key]' },
      { label: 'GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, replace: '[已脱敏 GitHub token]' },
      { label: 'JWT', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replace: '[已脱敏 JWT]' },
      { label: 'credential assignment', pattern: /(\b(?:api[_ -]?key|access[_ -]?token|auth(?:entication)?[_ -]?token|password|passwd|secret)\b\s*[:=]\s*)(["']?)([A-Za-z0-9_./+=:@-]{8,})(\2)/gi, replace: '$1[已脱敏]$4' },
    ];

    function scanText(input) {
      const original = typeof input === 'string' ? input : String(input ?? '');
      let redacted = original;
      const findings = [];
      for (const rule of SECRET_RULES) {
        rule.pattern.lastIndex = 0;
        const next = redacted.replace(rule.pattern, rule.replace);
        if (next !== redacted) findings.push(rule.label);
        redacted = next;
      }
      return { changed: redacted !== original, findings: [...new Set(findings)], redactedText: redacted };
    }

    function RecoveryControl({ useInput, inputActions, uiWorkspace, t }) {
      const input = useInput(state => state);
      const [open, setOpen] = useState(false);
      const [status, setStatus] = useState('');
      const result = scanText(input && input.draft);

      const canEdit = !input || input.phase === 'plain';
      const notify = text => {
        setStatus(text);
        if (inputActions && typeof inputActions.persistDraft === 'function') inputActions.persistDraft();
      };

      const redact = () => {
        if (!canEdit) return notify(t('unavailable'));
        if (inputActions && typeof inputActions.setDraft === 'function') {
          inputActions.setDraft(result.redactedText);
          notify(t('redacted'));
        }
      };

      const newSession = () => {
        const safeDraft = result.changed ? result.redactedText.trim() : '';
        if (uiWorkspace && typeof uiWorkspace.startSession === 'function') {
          try {
            if (safeDraft) {
              uiWorkspace.startSession(undefined, { prompt: safeDraft, whenDraftExists: 'replace' });
              notify(t('opened'));
            } else {
              uiWorkspace.startSession();
              notify(t('openedBlank'));
            }
            return;
          } catch (_error) {
            // Fall through to the explicit sidebar guidance below.
          }
        }
        notify(t('unavailableWorkspace'));
      };

      const panelStyle = {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        margin: '6px 0 2px',
        padding: 10,
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 12,
        lineHeight: 1.45,
        maxWidth: 520,
      };
      const buttonStyle = {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 7,
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        padding: '5px 9px',
        cursor: 'pointer',
        font: 'inherit',
      };

      return h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } },
        h('button', {
          type: 'button',
          title: t('title'),
          'aria-expanded': open,
          onClick: () => setOpen(value => !value),
          style: { ...buttonStyle, background: 'transparent' },
        }, '🛡 ', t('button')),
        open && h('div', { style: panelStyle },
          h('strong', null, t('title')),
          h('div', { style: { color: result.changed ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-secondary)' } }, result.changed ? t('findings') : t('noFindings')),
          h('div', null, t('note')),
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
            result.changed && h('button', { type: 'button', onClick: redact, style: buttonStyle }, t('redact')),
            h('button', { type: 'button', onClick: newSession, style: buttonStyle }, t('newSession')),
            result.changed && h('button', { type: 'button', onClick: () => { if (canEdit && inputActions && typeof inputActions.setDraft === 'function') { inputActions.setDraft(''); notify(t('cleared')); } else notify(t('unavailable')); }, style: buttonStyle }, t('clear')),
          ),
          status && h('div', { role: 'status', style: { color: 'var(--dsw-alias-state-success-primary)' } }, status),
        ),
      );
    }

    return {
      inject: ['slots', 'uiWorkspace'],
      apply(ctx) {
        const locale = ctx.get('locale');
        if (locale) {
          ctx.effect(() => locale.register(NS, {
            en: {
              button: 'Safety check', title: 'QQ safety recovery', noFindings: 'No common key format found. The provider may still block content by policy.', findings: 'Possible credential format detected. Redact it before continuing in a new session.', redact: 'Redact draft', newSession: 'New safe session', clear: 'Clear draft', note: 'This plugin does not bypass provider safety rules or send content automatically.', redacted: 'Common credential formats were replaced. Review the text before sending.', opened: 'A new session was opened with the redacted draft. Review it and send manually.', openedBlank: 'A blank new session was opened. Remove high-risk content and restate the request abstractly.', unavailable: 'The input is busy and cannot be edited yet.', unavailableWorkspace: 'New-session control is unavailable; use New Session in the sidebar.', cleared: 'The current draft was cleared.',
            },
            zh: fallback,
          }), 'qq-safe-recovery: client dictionaries');
        }
        const t = locale ? locale.bind(NS) : key => fallback[key] || key;
        const uiWorkspace = ctx.get('uiWorkspace');
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'qq-safe-recovery',
          order: 20,
        }, props => h(RecoveryControl, { ...props, uiWorkspace, t })));
      },
    };
  },
});
