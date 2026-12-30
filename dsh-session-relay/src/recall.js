import { calibration, listRecords, memoryRequest, own, PAGE, readRecord, records, reviewMarker, verifiedPointers } from './memory.js';
import { taskAnchor } from './anchor.js';

async function showAnchor(session, state, signal, forUser = false) {
  if (state.closed) return '上一目标已完成，未沿用旧任务。用 /relay audit 核对上次交付。';
  const text = await taskAnchor(session, state, signal, true, forUser);
  if (!text) return '本阶段没有可定位的任务原文。用 /relay memory 查看记录，或补充任务和交付条件。';
  return forUser ? text + '\n用 /relay status 查运行状态；仅查看不会续跑。' : text;
}

function review(session, state, args) {
  if (state.closed || !own(session, state.goal)) throw new Error('没有本会话待验收的目标。');
  if (args.version !== state.epoch) throw new Error('任务或工作状态已变化，请重新 audit。');
  const required = new Set(records(session, state, true).map(r => r.seq));
  const ids = args.checks.map(c => c.seq);
  if (ids.some(n => !required.has(n)) || new Set(ids).size !== ids.length) throw new Error('序号重复或不属于本目标，请按 audit 列表核对。');
  // The receipt becomes effective only if a matching successful tool/result
  // is committed to this Session. Returning it does not arm or complete a goal.
  return `${reviewMarker(state.epoch, ids)} 模型自查，不代表独立验收。\n`
    + args.checks.map(c => `#${c.seq} ${JSON.stringify(c.evidence).replaceAll('<', '\\u003c')}`).join('\n');
}

export function memoryTool(memoryOf, shutdown) {
  const number = { type: 'integer' };
  return {
    name: 'relay_memory', host: 'independent',
    description: '同会话历史，非新授权。anchor 查当前阶段任务起点、目标与修正，memory 查输入与方案，read 按 seq 读原文或自查依据，audit 分页核对。review 提交 audit 的 version 和 checks，写明验证依据或修订原因。',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['anchor', 'memory', 'read', 'audit', 'review'] },
      page: number, seq: number, offset: number, version: number,
      checks: { type: 'array', description: '仅 review 需非空，其他操作可传 []', maxItems: PAGE, items: { type: 'object', additionalProperties: false,
        required: ['seq', 'evidence'], properties: { seq: number, evidence: { type: 'string', minLength: 4, maxLength: 360 } } } },
    } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(raw, exec) {
      const signal = AbortSignal.any([shutdown, exec.signal]);
      signal.throwIfAborted();
      const session = exec.agent?.session;
      if (!session || session.id !== exec.agent.id) throw new Error('仅供当前会话使用。');
      const parsed = memoryRequest.safeParse(raw);
      if (!parsed.success) throw new Error('用法：anchor；memory/audit [page]；read seq [offset]；review version checks[{seq,evidence(4–360字符)}]。');
      const args = parsed.data;
      const state = memoryOf(session);
      if (args.action === 'anchor') return showAnchor(session, state, signal);
      if (args.action === 'review') return review(session, state, args);
      if (args.action === 'read') return readRecord(session, state, args.seq, args.offset, signal);
      return listRecords(session, state, args.action === 'audit', args.page, signal);
    },
  };
}

// Deliberately narrow: opt-in /relay --review only, never a native or other
// plugin's goal. The Host still owns all authority and revision checks.
export function completionGuard(memoryOf, goals, exec) {
  if (exec.name !== 'update_goal' || exec.arguments?.action !== 'complete' || !exec.agent?.session) return;
  const { session } = exec.agent;
  const state = memoryOf(session);
  if (!state.strict || state.closed || !own(session, state.goal)) return;
  const goal = goals?.get(exec.agent);
  if (!goal || goal.id !== exec.arguments.goal_id || goal.revision !== exec.arguments.revision) return;
  const checked = verifiedPointers(session, state);
  const missing = records(session, state, true).filter(r => !checked.has(r.seq));
  if (!missing.length) return;
  return `逐项验收仍缺 ${missing.length} 项依据（${missing.slice(0, PAGE).map(r => '#' + r.seq).join('、')}）。先单独用 relay_memory audit 核对，再用 review 提交真实依据；工具不可用时暂停并告诉用户。`;
}

function install(ctx, name, register) {
  if (ctx.inject) ctx.inject([name], child => { register(child.get(name)); });
  else if (ctx.get(name)) register(ctx.get(name));
}

export const restoreReview = '此目标开启了逐项验收。请先开启任务记忆，并确认当前预设可用 relay_memory 和 update_goal。';

export function protectDisabledReviews(ctx, modeOf) {
  install(ctx, 'tools', tools => tools.guard(exec => {
    if (exec.name !== 'update_goal' || !['complete','resume'].includes(exec.arguments?.action) || !exec.agent?.session) return;
    const state = modeOf(exec.agent.session);
    if (state.strict && own(exec.agent.session, state.goal)) return restoreReview;
  }));
}

export function registerMemory(ctx, memoryOf, shutdown) {
  const tool = memoryTool(memoryOf, shutdown);
  const available = agent => {
    try {
      const registered = ctx.get('tools')?.get(tool.name, agent);
      return !!registered && (registered === tool || registered.origin === tool || registered.execute === tool.execute);
    } catch { return false; }
  };
  install(ctx, 'tools', tools => {
    tools.register(tool);
    tools.guard(exec => completionGuard(memoryOf, ctx.get('goals'), exec));
  });
  install(ctx, 'systemPrompt', prompt => prompt.context({
    name: 'session-relay-review', order: 810, interpolate: false,
    text: ({ session, agent }) => session ? calibration(session, memoryOf(session), available(agent)) : '',
  }));
  return available;
}

export async function memoryCommand(session, state, line, signal) {
  if (line === 'anchor') return { kind: 'success', text: await showAnchor(session, state, signal, true) };
  const match = /^(?:(memory|audit)(?:\s+(\d+))?|read\s+#?(\d+)(?:\s+(\d+))?)$/u.exec(line);
  if (!match) return { kind: 'error', text: '用法：/relay anchor、/relay memory [页码]、/relay read 序号 [偏移]、/relay audit [页码]。' };
  try {
    const text = match[1] ? await listRecords(session, state, match[1] === 'audit', Number(match[2] ?? 1), signal)
      : await readRecord(session, state, Number(match[3]), Number(match[4] ?? 0), signal);
    return { kind: 'success', text };
  } catch (error) {
    signal.throwIfAborted();
    return { kind: 'error', text: error.message };
  }
}
