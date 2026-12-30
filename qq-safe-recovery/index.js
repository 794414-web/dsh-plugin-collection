const SECRET_RULES = [
  {
    label: 'private key',
    pattern: /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,
    replace: '[REDACTED PRIVATE KEY]',
  },
  {
    label: 'bearer token',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    replace: 'Bearer [REDACTED TOKEN]',
  },
  {
    label: 'OpenAI-style key',
    pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g,
    replace: '[REDACTED API KEY]',
  },
  {
    label: 'GitHub token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g,
    replace: '[REDACTED GITHUB TOKEN]',
  },
  {
    label: 'JWT',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: '[REDACTED JWT]',
  },
  {
    label: 'credential assignment',
    pattern: /(\b(?:api[_ -]?key|access[_ -]?token|auth(?:entication)?[_ -]?token|password|passwd|secret)\b\s*[:=]\s*)(["']?)([A-Za-z0-9_./+=:@-]{8,})(\2)/gi,
    replace: '$1[REDACTED]$4',
  },
];

export function inspectText(input) {
  const original = typeof input === 'string' ? input : String(input ?? '');
  let redacted = original;
  const findings = [];
  for (const rule of SECRET_RULES) {
    rule.pattern.lastIndex = 0;
    const next = redacted.replace(rule.pattern, rule.replace);
    if (next !== redacted) findings.push(rule.label);
    redacted = next;
  }
  return {
    changed: redacted !== original,
    findings: [...new Set(findings)],
    redactedText: redacted,
  };
}

export const inject = ['tools'];

export function apply(ctx) {
  const tools = ctx.get('tools');
  if (!tools) return;

  ctx.effect(() => tools.register({
    name: 'qq_safe_scan_text',
    description: 'Scan text locally for common credentials and return a redacted copy. Never sends the input to a network service.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to inspect locally.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          changed: { type: 'boolean' },
          findings: { type: 'array', items: { type: 'string' } },
          redactedText: { type: 'string' },
        },
        required: ['changed', 'findings', 'redactedText'],
        additionalProperties: false,
      },
      render(_args, value) {
        const result = value && typeof value === 'object' ? value : {};
        const findings = Array.isArray(result.findings) ? result.findings.join(', ') : 'none';
        return [{
          type: 'text',
          text: `Local scan complete. Findings: ${findings}. A redacted copy is available in the result; the original input was not transmitted.`,
        }];
      },
    },
    async execute(args) {
      return inspectText(args && typeof args === 'object' ? args.text : '');
    },
  }), 'qq-safe-recovery: local scan tool');
}
