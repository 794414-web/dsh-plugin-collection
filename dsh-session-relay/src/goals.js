import { ANCHOR_SOURCE, ROUND_SOURCE } from './rounds.js';

// DSH owns durable goals, runtime activation, idle scheduling and stop fences.
// Never use a timer or manufacture a follow-up in response to a stop/error.
const LONG = Number.MAX_SAFE_INTEGER;
const phases = { active: '进行中', paused: '已暂停', blocked: '已阻塞', complete: '已完成' };
const error = text => ({ kind: 'error', text });

function describe(goal, maintenance = true) {
  const running = goal.phase === 'active' && goal.activation === 'armed';
  const label = goal.phase === 'active' && !running ? '待恢复（自动续跑已停止）' : phases[goal.phase];
  const limit = goal.maxGoalRounds === LONG ? '长跑模式' : `上限 ${goal.maxGoalRounds} 轮`;
  const action = running ? (!maintenance && goal.maxGoalRounds === LONG
    ? '历史维护已关闭，长跑保护不可用，请用 /relay pause 暂停。' : '自动续跑已开启，会消耗模型额度。/relay pause 暂停。')
    : goal.phase === 'complete' ? '自动续跑已结束。'
      : goal.roundsStarted >= goal.maxGoalRounds ? '已达轮数上限，请检查目标和预算。'
        : !maintenance && goal.maxGoalRounds === LONG ? '恢复长跑前请先开启历史维护。'
          : '不会自动启动。检查后用 /relay resume 继续，会消耗模型额度。';
  return `目标${label}：${goal.objective}\n已启动 ${goal.roundsStarted} 轮（${limit}）。${action}`
    + (goal.blockedReason ? `\n原因：${goal.blockedReason.message}` : '');
}

export function goalStatus(goals, agent, maintenance) {
  if (!goals) return '当前环境未加载 DSH 目标服务，无法自动续跑。';
  const current = goals.get(agent);
  return current ? describe(current, maintenance) : '未设置自动任务。用 /relay run 目标和验收条件 启动，会消耗模型额度。';
}

export function runOptions(input) {
  let objective = input.slice(3).trim();
  const flags = new Set();
  while (objective.startsWith('--')) {
    if (/^--(?:\s|$)/u.test(objective)) {
      return { long: flags.has('--long'), review: flags.has('--review'), objective: objective.slice(2).trim() };
    }
    const flag = /^--(?:long|review)(?=\s|$)/u.exec(objective)?.[0];
    if (!flag || flags.has(flag)) break;
    flags.add(flag);
    objective = objective.slice(flag.length).trim();
  }
  // Never silently turn a misplaced option into goal text or opt a user
  // into an expensive long run because an example mentions --long.
  if (/(?:^|\s)--/u.test(objective)) return { invalid: true };
  return { long: flags.has('--long'), review: flags.has('--review'), objective };
}

export function goalCommand(goals, agent, input, maintenance = true, canReview = false) {
  if (!goals) return error('当前环境未加载 DSH 目标服务，无法自动续跑。');
  const current = goals.get(agent);
  if (input === 'pause' || input === 'resume') {
    if (!current || current.phase === 'complete') return error('没有待续跑目标。用 /relay run 目标和验收条件 新建。');
    if (input === 'pause' && current.phase !== 'active') return error(describe(current, maintenance));
    if (input === 'resume' && !maintenance && current.maxGoalRounds === LONG) return error(describe(current, maintenance));
    if (input === 'resume' && (current.roundsStarted >= current.maxGoalRounds || current.activation === 'armed')) {
      return error(describe(current, maintenance));
    }
    const ref = { id: current.id, revision: current.revision };
    return { kind: 'success', text: describe(goals[input](agent, ref), maintenance) };
  }
  const { long, review, objective, invalid } = runOptions(input);
  if (invalid) return error('未启动目标。--long、--review 只能各用一次，须放在目标前。原文含命令参数时用 -- 分隔，例如 /relay run --review -- 执行 npm test --verbose。');
  if (long && !maintenance) return error('历史维护已关闭，长跑模式不可用。普通任务请用 /relay run 目标。');
  if (!objective) return error('用法：/relay run [--long] [--review] 目标和验收条件。长跑模式可能持续消耗额度。');
  if (review && !canReview) return error('未启动目标。请先开启任务记忆，确认当前预设可用 relay_memory 和 update_goal。');
  if (current && current.phase !== 'complete') {
    return error(`已有未完成目标，未覆盖。请用 /goal edit 修改或 /goal clear 清除。\n${describe(current, maintenance)}`);
  }
  const goal = goals.create(agent, { objective, ...(long && { maxGoalRounds: LONG }) });
  return { kind: 'success', text: describe(goal) + (review ? '\n已开启逐项验收：包括本阶段建目标前的输入。用 /relay audit 查看依据，模型自查不代替人工验收。' : '') };
}

// Block only the next autonomous long-mode round. Don't classify tool work,
// human input, a revised objective or an ordinary bounded goal as stalled.
export function stopRepeatedRound(goals, agent, messages, historyOf) {
  if (!goals || messages?.length !== 1) return false;
  const source = messages[0].source;
  if (source?.kind !== 'goal' || source.round < 4) return false;
  const goal = goals.get(agent);
  if (goal?.maxGoalRounds !== LONG || goal.phase !== 'active' || goal.activation !== 'armed'
    || goal.id !== source.goalId || goal.revision !== source.revision || goal.roundsStarted + 1 !== source.round) return false;
  const { nodes } = historyOf(agent.session);
  let round = source.round - 1;
  let last;
  let awaitingPrompt = false;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (node.type === 'system/message' || node.type === 'developer/message') continue;
    const event = agent.session.eventAt(node.seq);
    if (node.type === 'user/message' && ['runtime-context', ANCHOR_SOURCE].includes(event?.data.source?.kind)) continue;
    if (!awaitingPrompt) {
      if (node.type !== 'assistant/message' || node.calls || event?.data.interrupted) return false;
      const text = event?.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
      if (!text || (last !== undefined && last !== text)) return false;
      last = text;
      awaitingPrompt = true;
    } else {
      const prior = event?.data.source;
      // A relay hint is not a new goal round. Walk back through it and
      // require the earlier answer to match as well, never skip real work.
      if (node.type === 'user/message' && prior?.kind === ROUND_SOURCE) {
        awaitingPrompt = false;
        continue;
      }
      if (node.type !== 'user/message' || prior?.kind !== 'goal' || prior.goalId !== goal.id
        || prior.revision !== goal.revision || prior.round !== round) return false;
      if (round === source.round - 3) {
        goals.block(agent, { id: goal.id, revision: goal.revision }, {
          code: 'relay-no-progress', message: '连续三轮答复相同且未调用工具，请检查目标与工作区后再恢复。',
        });
        return true;
      }
      round--;
      awaitingPrompt = false;
    }
  }
  return false;
}
