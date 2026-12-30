import Schema from '@deepseek-ai/schemastery';
import { z } from 'zod';
import { LOCAL_PROVIDERS } from './checkpoint.js';
import { DEFAULT_MIN_STEPS, MAX_MIN_STEPS } from './rounds.js';
import { DEFAULT_COMPACT_AFTER, DEFAULT_COMPACT_AFTER_TOKENS, DEFAULT_RETAIN_ASSISTANTS } from './history.js';
import { DEFAULT_ROTATE_AFTER } from './budget.js';

export const UNGROUPED = '@ungrouped';
const limits = {
  compactAfterTurns: [0, 9999, 0, '每完成多少轮后压缩，0 不按轮数触发'],
  compactAfter: [2, 99, DEFAULT_COMPACT_AFTER, '模型可见的回复条数阈值（含工具步骤）'],
  compactAfterTokens: [10000, 10000000, DEFAULT_COMPACT_AFTER_TOKENS, '模型可见历史的 token 阈值'],
  retainAssistants: [0, 98, DEFAULT_RETAIN_ASSISTANTS, '尽量保留的最近回复数，必须小于回复条数阈值'],
  rotateAfter: [1, 99, DEFAULT_ROTATE_AFTER, '每个 Responses 上游标识的请求次数上限'],
};
const switches = {
  enabled: [true, '启用会话接力'], compactHistory: [true, '自动维护历史并对指定接入执行本地交接'],
  taskMemory: [true, '任务记忆和逐项验收。关闭前请先暂停验收任务。'],
  logRotations: [true, '在 DSH 日志中记录轮换和压缩'],
  rotateOnCompact: [false, '本插件自动压缩后为兼容的 Responses 接入更换上游标识'],
  allWorkspaces: [true, '应用到所有会话分组'], allProviders: [true, '应用到所有模型接入'],
};
const lists = {
  workspaceIds: [[], '选中的会话分组'], providerIds: [[], '选中的模型接入'],
  localProviders: [[...LOCAL_PROVIDERS], '仅在本地交接的摘要接入'],
};
const map = (fields, fn) => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, fn(...v)]));
const fields = () => map(limits, (min, max, value, text) => Schema.number().min(min).max(max).step(1).default(value).description(text));
export const Config = Schema.object({
  ...fields(), ...map(switches, (value, text) => Schema.boolean().default(value).description(text)),
  ...map(lists, (value, text) => Schema.array(Schema.string()).default(value).description(text)),
  minStepsPerRound: Schema.number().min(0).max(MAX_MIN_STEPS).step(1).default(DEFAULT_MIN_STEPS)
    .description('自动目标轮最低步数；追加可能增加费用。0 关闭追加，不关闭目标续跑。'),
  rules: Schema.array(Schema.object({ kind: Schema.union(['workspace', 'provider']).required(),
    id: Schema.string().required(), ...fields() })).default([]).description('单独的分组阈值；会话分组优先于接入'),
});

const id = z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f]+$/).refine(v => v.trim() === v);
const unique = values => new Set(values).size === values.length;
const thresholdFields = map(limits, (min, max) => z.number().int().min(min).max(max));
const validTail = v => v.retainAssistants < v.compactAfter;
const rule = z.strictObject({ kind: z.enum(['workspace', 'provider']), id, ...thresholdFields }).refine(validTail);
export const settingsSchema = z.strictObject({
  ...thresholdFields, ...map(switches, () => z.boolean()), ...map(lists, () => z.array(id).max(512).refine(unique)),
  minStepsPerRound: z.number().int().min(0).max(MAX_MIN_STEPS),
  rules: z.array(rule).max(512).refine(rows => unique(rows.map(row => `${row.kind}:${row.id}`))),
}).refine(validTail, 'retainAssistants must be below compactAfter').refine(s => (s.allWorkspaces || s.workspaceIds.length) && (s.allProviders || s.providerIds.length));

export function settingsOf(config) {
  const defaults = Config({});
  // Only project known fields; never include unrelated raw profile values.
  return settingsSchema.parse(Object.fromEntries(Object.keys(defaults).map(key => [key, config[key] ?? defaults[key]])));
}

export function directory(ctx) {
  const registry = ctx.get('workspaceRegistry');
  return {
    workspaces: registry ? registry.list().map(({ id, title }) => ({ id, name: title })) : null,
    providers: ctx.llm.listProviders().map(({ id, name }) => ({ id, name: name || id })),
    defaults: settingsOf({}), limits: map(limits, (min, max) => [min, max]),
  };
}

export function createPolicy(ctx, config) {
  const rules = new Map(config.rules.map(r => [`${r.kind}:${r.id}`, r]));
  const byWorkspace = !config.allWorkspaces || config.rules.some(r => r.kind === 'workspace');
  function scope(sessionId, provider) {
    let workspace;
    if (byWorkspace && sessionId) {
      const registry = ctx.get('workspaceRegistry');
      if (registry) workspace = registry.resolveBySession(sessionId)?.id ?? UNGROUPED;
    }
    const active = (config.allWorkspaces || !!workspace && config.workspaceIds.includes(workspace)) &&
      (config.allProviders || !!provider && config.providerIds.includes(provider));
    const rule = (workspace && rules.get(`workspace:${workspace}`)) || (provider && rules.get(`provider:${provider}`));
    return { active, policy: rule || config, source: rule?.kind ?? 'default' };
  }
  const localRoute = provider => config.localProviders.includes(provider) &&
    (config.allProviders || config.providerIds.includes(provider));
  return { scope, localRoute };
}
