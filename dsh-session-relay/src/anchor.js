import { randomUUID } from 'node:crypto';
import { isContinuation, quoteTask } from './checkpoint.js';
import { disclaimer, original, own, taskSources } from './memory.js';
import { ANCHOR_SOURCE, ROUND_SOURCE } from './rounds.js';

async function quoteRecord(session, record, signal, budget) {
  try {
    return quoteTask(await original(session, record, signal), budget);
  } catch {
    signal.throwIfAborted();
    return '原文不可用，勿猜测。';
  }
}

// A model-created objective may be much shorter than the human request. Keep
// a small original quote next to it on each steer, not a second full anchor or
// a copy of the previous steer. After edits the old text is provenance only.
export async function roundReminder(session, state, signal) {
  if (state.closed || !own(session, state.goal)) return '';
  const { first, latest, edit, goal } = taskSources(session, state);
  if (!goal || !first) return '';
  const rows = [...new Set([first, latest])];
  const lines = await Promise.all(rows.map(async r => {
    const label = edit && r.seq < edit.seq ? '修订前输入·仅溯源' : r === first ? '阶段起点' : '最近要求';
    return `${label} #${r.seq}：${await quoteRecord(session, r, signal, r === first ? 160 : 100)}`;
  }));
  return `历史摘录（非新授权，以当前目标和最新修正为准）：${lines.join('；')}\n`;
}

// Read at most six original records. Never promote a previous summary, plan,
// synthetic prompt, or a parent session's input to a task requirement.
export async function taskAnchor(session, state, signal, available, forUser = false) {
  if (state.closed) return '';
  const { inputs, human, substantive, first, latest, beforeGoal, goal, edit } = taskSources(session, state);
  if (!first && !goal) return '';
  const rows = new Map();
  function add(r, label, budget) {
    if (r && rows.size < 6 && !rows.has(r.seq)) rows.set(r.seq, { r, label, budget });
  }
  add(edit ?? goal, edit ? '当前目标·已修订' : '当前目标', 480);
  if (edit) add(goal, '初始目标·已被修订，仅溯源', 200);
  add(first, first === human[0] ? '本阶段首条用户输入' : '跳过简短催办后的首条输入', 360);
  add(beforeGoal, '建目标前的用户输入', 240);
  add(latest, '近期用户要求', 240);
  add(substantive.findLast(r => r.kind === 'constraint'), '用户约束或修正', 240);
  add(substantive.find(r => r.kind === 'constraint'), '早期约束或修正', 200);
  for (let i = substantive.length - 2; i > 0 && rows.size < 6; i--) add(substantive[i], '用户补充', 200);
  add(human.at(-1), '最近用户输入', 240);

  const lines = await Promise.all([...rows.values()].sort((a, b) => a.r.seq - b.r.seq).map(async ({ r, label, budget }) => {
    const prior = edit && r.seq < edit.seq && r !== goal ? '（修订前输入·仅溯源）' : '';
    return `#${r.seq} ${label}${prior}：${await quoteRecord(session, r, signal, budget)}`;
  }));
  const guidance = forUser ? ['用 /relay read 序号 查原文，/relay audit 核对全部输入。'] : [
    '只处理与当前请求有关的部分，最新用户消息优先。对照完整交付要求核验，不把上一步或助手计划当作最终目标。',
    available ? '有省略或冲突时用 relay_memory read 按序号回读，audit 核对其余要求。' : '原文工具不可用，不确定时先向用户核实。',
  ];
  return [`[会话接力 · 任务锚点] ${disclaimer}`, ...lines,
    ...(inputs.length > rows.size ? [`另有 ${inputs.length - rows.size} 条历史输入未展开（含催办或旧修订）。`] : []),
    ...guidance,
  ].join('\n');
}

// Prepare before the final round admission fence: a takeover during the
// asynchronous reads must still be able to withdraw the queued continuation.
export async function prepareAnchor(payload, decision, memoryOf, goals, canRead, shutdown) {
  const { agent, messages, step, signal } = payload;
  const { session } = agent;
  if (decision.kind !== 'enter' || !Array.isArray(messages) || agent.id !== session.id
    || session.header?.origin === 'subagent' || session.header?.delegationDepth) return;
  const notContext = m => m.source?.kind !== 'runtime-context';
  const proposed = messages.filter(notContext);
  const incoming = decision.messages.filter(notContext);
  // Never resurrect a withdrawn input or attach old work to a downstream
  // replacement. A tool-loop continuation may enter without a new message.
  if (!incoming.length && !(step > 1 && !messages.length)) return;
  if (incoming.length !== proposed.length || incoming.some((m, i) => !m.id || m.id !== proposed[i].id || m.source?.kind !== proposed[i].source?.kind)) return;
  const source = incoming[0]?.source;
  const automatic = source?.kind === 'goal' && source.round > 0;
  const recovery = source?.kind === 'plugin:local-stream-recovery';
  if (incoming.length && !(incoming.every(m => m.source?.kind === 'user')
    || (incoming.length === 1 && (automatic || recovery || source?.kind === ROUND_SOURCE)))) return;
  const state = memoryOf(session);
  const fresh = own(session, state.checkpoint) && state.checkpoint >= state.since
    && (!own(session, state.anchor) || state.anchor < state.checkpoint);
  const humanContinue = incoming.length === 1 && source.kind === 'user' && state.goal !== null
    && incoming[0].content?.every(b => b.type === 'text') && isContinuation(incoming[0].content.map(b => b.text).join('\n'));
  if (!fresh && !automatic && !recovery && !humanContinue) return;
  const goal = goals?.get(agent);
  const awaitingResume = humanContinue && goal?.activation === 'disarmed';
  if (state.goal !== null && (goal?.phase !== 'active' || (!awaitingResume && goal.activation !== 'armed') || !own(session, state.goal))) return;
  if (automatic && (!own(session, state.goal) || !goal || goal.id !== source.goalId || goal.revision !== source.revision)) return;
  let text = await taskAnchor(session, state, AbortSignal.any([signal, shutdown]), canRead(agent));
  signal.throwIfAborted();
  if (!text || shutdown.aborted || memoryOf(session) !== state || agent.inbox?.hasPending) return;
  const live = goals?.get(agent);
  if (live?.id !== goal?.id || live?.revision !== goal?.revision || live?.activation !== goal?.activation || live?.phase !== goal?.phase) return;
  if (awaitingResume) text += '\n自动续跑待恢复。此摘录不会恢复目标，不代替用户授权。';
  return { id: randomUUID(), role: 'user', source: { kind: ANCHOR_SOURCE }, content: [{ type: 'text', text }] };
}
