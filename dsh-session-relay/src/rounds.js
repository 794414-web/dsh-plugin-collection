import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { quoteTask } from './checkpoint.js';

export const ROUND_SOURCE = 'plugin:local-session-relay/round';
export const ANCHOR_SOURCE = 'plugin:local-session-relay/anchor';
export const DEFAULT_MIN_STEPS = 15;
export const MAX_MIN_STEPS = 60;

export function roundPolicy(min) {
  if (min < 2) return '同轮追加已关闭；不关闭 DSH 目标续跑。';
  return `所有自动目标轮：未完成且可继续时，不足 ${min} 步会在同轮继续。完成可提前结束，${min} 步不是上限。普通对话不受影响；追加可能增加费用和耗时。自动轮中人工插话会停止后续自动续跑。`;
}

// The loop emits one step/end per admitted model step, not per tool or
// request attempt. Track the open turn independently of the compacted surface.
// Only event pointers and the admitted goal identity survive projection replay.
const ordinal = z.number().int().nonnegative();
const round = z.object({ goalId: z.string(), revision: ordinal, round: ordinal, seq: ordinal });

// Keep the admitted identity for human takeover even if the floor no longer
// applies. The native goal driver, not a steering loop, joins delegated work.
const yieldToDriver = state => state.yielded ? state : { ...state, yielded: true };

export const roundProjection = {
  key: 'sessionRelayRound', stateVersion: 2,
  stateSchema: z.object({
    turn: ordinal, step: ordinal, ended: z.boolean(), yielded: z.boolean(),
    goal: round.nullable(), textSeqs: z.array(ordinal).max(3),
  }).nullable(),
  init: () => null,
  apply(s, { type, data, seq, surfaceOp }) {
    if (type === 'turn/start') return { turn: data.turn, step: 0, ended: true, yielded: false, goal: null, textSeqs: [] };
    if (!s) return s;
    switch (type) {
      case 'turn/end': case 'goal/change': return null;
      case 'model/selection': case 'subagent/catalog': return yieldToDriver(s);
      case 'tool/call': return data.name === 'send_message' ? yieldToDriver(s) : s;
      case 'tool/result': return data.error || data.message?.isError ? yieldToDriver(s) : s;
      case 'step/start':
        if (!s.ended || data.turn !== s.turn || data.step !== s.step + 1) return null;
        return { ...s, step: data.step, ended: false };
      case 'user/message': {
        if (surfaceOp !== 'append') return s;
        const source = data.source;
        if (source?.kind === 'runtime-context' || source?.kind === ROUND_SOURCE || source?.kind === ANCHOR_SOURCE) return s;
        // No ordinary chat, human steering, recovery turn or competing producer.
        if (s.goal) return yieldToDriver(s);
        if (source?.kind !== 'goal' || !(source.round > 0) || s.step !== 1 || s.ended) return null;
        const { goalId, revision, round } = source;
        return { ...s, goal: { goalId, revision, round, seq } };
      }
      case 'assistant/message': {
        if (!s.goal || data.interrupted || s.ended || s.turn !== data.turn || s.step !== data.step) return null;
        const finish = data.stream?.findLast(r => r.type === 'chunk' && r.chunk?.type === 'finish')?.chunk.reason?.kind;
        if (finish !== 'stop' && finish !== 'tool-calls') return null;
        // A tool explicitly concluding the turn is not a short text answer.
        const textOnly = finish === 'stop' && !data.message.content.some(b => b.type === 'tool-call');
        return { ...s, textSeqs: textOnly ? [...s.textSeqs.slice(-2), seq] : [] };
      }
      case 'step/end':
        return s.goal && !s.ended && data.turn === s.turn && data.step === s.step ? { ...s, ended: true } : null;
      default: return s;
    }
  },
};

// Only interpret an explicit request at the end, not an earlier quoted example.
const asksForInput = /(?:^|[。！？.!\n])[^\S\n]*(?:请(?:您|你)?(?:先)?(?:确认|批准|授权|选择|提供)|需要(?:您|你)(?:确认|批准|授权|提供)|等待(?:您|你|用户)(?:的)?(?:确认|授权|回复)|please (?:confirm|approve|authorize|provide)|(?:can|could|would) you (?:confirm|approve|provide))[^。！.\n]{0,160}[。！？.!?]?$/iu;
const textAt = (session, seq) => session.eventAt(seq)?.data.message?.content
  .filter(b => b.type === 'text').map(b => b.text).join('').trim();
const ours = message => message.source?.kind === ROUND_SOURCE;

export function createRoundGuard(ctx, stateOf, min, shutdown, reminder) {
  const pending = new WeakMap();
  const halted = new WeakMap();

  function activeRound(agent) {
    if (min < 2 || shutdown.aborted || agent.status !== 'running'
      || ctx.get('agents')?.get(agent.id) !== agent) return;
    const { session } = agent;
    if (session.header?.origin === 'subagent' || session.header?.delegationDepth) return;
    const s = stateOf(session);
    if (!s?.goal || !session.isOwnSeq(s.goal.seq)) return;
    const g = ctx.get('goals')?.get(agent);
    if (g?.phase === 'active' && g.activation === 'armed' && g.id === s.goal.goalId
      && g.revision === s.goal.revision && g.roundsStarted === s.goal.round) return s;
  }

  function eligible(agent, turn, signal) {
    if (signal.aborted || agent.inbox?.hasPending !== false) return;
    const s = activeRound(agent);
    if (s?.ended && s.turn === turn && s.textSeqs.length) return s;
  }

  // Do not turn a handoff to the human into a new autonomous round at the
  // next idle edge. Neither cancel the user's input nor change the goal ref.
  function halt(agent, state, reason) {
    ctx.get('goals').disarm(agent);
    halted.set(agent, { goal: state.goal, reason });
    ctx.logger?.info(`session relay: ${reason}，自动续跑已停止。`);
  }

  function inserted({ agent, message }) {
    if (message.source?.kind !== 'user') return;
    const s = activeRound(agent);
    if (s) halt(agent, s, '自动轮中收到人工输入');
  }

  async function stopping({ agent, turn, signal }) {
    if (pending.has(agent)) return;
    const s = eligible(agent, turn, signal);
    if (!s) return;
    const text = textAt(agent.session, s.textSeqs.at(-1));
    // Even at the floor a confirmation must win over the next native round.
    if (text && asksForInput.test(text)) return halt(agent, s, '答复正在等待人工确认');
    if (s.yielded) return;
    if (!text) return halt(agent, s, '没有可继续的文字答复');
    if (s.textSeqs.length === 3 && s.textSeqs.slice(0, 2).every(n => textAt(agent.session, n) === text)) {
      return halt(agent, s, '同轮连续三次相同答复且未调用工具');
    }
    if (s.step >= min) return;
    const cancellation = AbortSignal.any([signal, shutdown]);
    let note = '';
    if (reminder) {
      try { note = await reminder(agent.session, cancellation); }
      catch (error) { if (cancellation.aborted) return; throw error; }
      // A user message, stop, unload or revised goal wins while reading.
      if (pending.has(agent) || eligible(agent, turn, signal) !== s) return;
    }
    const id = randomUUID();
    function release() {
      cancellation.removeEventListener('abort', discard);
      pending.delete(agent);
    }
    function discard() {
      release();
      if (agent.inbox.nextStep.some(m => m.id === id)) agent.inbox.remove(id);
    }
    pending.set(agent, { id, turn, step: s.step, release });
    cancellation.addEventListener('abort', discard, { once: true });
    try {
      const objective = ctx.get('goals').get(agent).objective;
      const hint = `[会话接力 · 第 ${s.goal.round} 轮 ${s.step}/${min} 步] 仍在同一目标轮，不是新请求或授权。`
        + (objective ? `\n当前目标（修订 ${s.goal.revision}）：${quoteTask(objective, 320)}\n` : '')
        + note
        + '有省略或目标不清先用 get_goal 核对。按用户最新修正推进未完成项；对照完整目标和验收条件验证后再提交完成。'
        + '不能安全继续时说明原因，需确认请明确询问。不要凑步数、重复执行或轮询。';
      agent.steer({ id, role: 'user', source: { kind: ROUND_SOURCE }, content: [{ type: 'text', text: hint }] });
    } catch (error) { release(); throw error; }
  }

  // Keep a queued hint narrowly bound to one next step. Stop with keepInbox,
  // a new goal revision, reload or an intervening human must not re-arm it.
  function admit({ agent, turn, step, signal }, decision) {
    const p = pending.get(agent);
    p?.release();
    if (decision.kind !== 'enter' || !decision.messages.some(ours)) return decision;
    const other = decision.messages.filter(m => !ours(m));
    const competing = other.some(m => m.source?.kind !== 'runtime-context');
    if (!competing && p && p.turn === turn && step === p.step + 1 && decision.messages.length === other.length + 1
      && decision.messages.some(m => ours(m) && m.id === p.id)) {
      const s = eligible(agent, turn, signal);
      if (s && !s.yielded && s.step === p.step) return decision;
    }
    return { ...decision, messages: competing ? other : [] };
  }

  function status(agent) {
    const last = halted.get(agent);
    const goal = last && ctx.get('goals')?.get(agent);
    const notice = goal?.activation === 'disarmed' && goal.id === last.goal.goalId && goal.revision === last.goal.revision
      ? `${last.reason}，自动续跑已停止。请核对后再恢复。\n` : '';
    return notice + roundPolicy(min);
  }
  return { stopping, inserted, admit, status };
}
