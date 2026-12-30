import { z } from 'zod';
import manifest from './package.json' with { type: 'json' };
import { RequestBudget } from './src/budget.js';
import { createRelay } from './src/relay.js';
import { installedCatalog, responsesDetector } from './src/protocol.js';
import { localSummary } from './src/checkpoint.js';
import { configPage } from './src/config-page.js';
import { createPolicy, directory, settingsOf, settingsSchema } from './src/settings.js';
export { Config } from './src/settings.js';
import { goalCommand, goalStatus, runOptions, stopRepeatedRound } from './src/goals.js';
import { createRoundGuard, roundPolicy, roundProjection } from './src/rounds.js';
import { memoryProjection, own, records, reviewModeProjection } from './src/memory.js';
import { prepareAnchor, roundReminder } from './src/anchor.js';
import { memoryCommand, protectDisabledReviews, registerMemory, restoreReview } from './src/recall.js';
import { assistantCount, createHistoryGuard, historyProjection, summaryProvider } from './src/history.js';

export const name = 'session-relay';
const title = `会话接力 v${manifest.version}`;
export const inject = ['llm', 'storageDomain', 'commands', 'sessionProjections'];

const recordSchema = z.object({
  version: z.literal(1),
  upstreamSessionId: z.string().uuid(),
  requests: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  totalRequests: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  updatedAt: z.string().datetime(),
}).strict();

// DomainSpec is a public structural contract. The storage facility validates
// records and acknowledges durability; no profile files or Session events are
// edited by this plugin.
const domainSpec = {
  name: 'session_relay',
  version: 1,
  layout: 'per-record',
  tables: { sessions: { valueSchema: recordSchema } },
};

function diagnosticCode(error) {
  const value = error?.code ?? error?.name;
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value) ? value : 'UNKNOWN';
}

export async function apply(ctx, raw) {
  const config = settingsOf(raw);
  configPage(ctx, { path: '/api/local-session-relay/settings', settings: config,
    describe: () => directory(ctx), validate: candidate => settingsSchema.parse(candidate) });
  if (!config.enabled) return;
  const { scope, localRoute } = createPolicy(ctx, config);
  const minimum = config.minStepsPerRound;
  const localRoutes = config.localProviders.filter(localRoute).join(' / ') || '无指定接入';

  let domain;
  let budget;
  let relay;
  let history;
  let finishSetup;
  const setupSettled = new Promise(resolve => { finishSetup = resolve; });
  const shutdown = new AbortController();
  const activeCommands = new Set();

  // Own the pending open before the first await. A dispose during open must
  // still close the eventual domain and must not install late registrations.
  // Shutdown blocks late calls while scoped registrations are withdrawn.
  ctx.effect(() => async () => {
    shutdown.abort(new Error('Session relay disabled'));
    try {
      await setupSettled;
      await history?.drain();
      await relay?.drain();
      await Promise.allSettled([...activeCommands]);
    } finally {
      try { await budget?.close(); }
      finally { await domain?.close(); }
    }
  });

  try {
    domain = await ctx.storageDomain.open(domainSpec);
    if (shutdown.signal.aborted || ctx.fiber?.uid === null) return;
    const historyHandle = await ctx.sessionProjections.register(historyProjection);
    if (shutdown.signal.aborted || ctx.fiber?.uid === null) return;
    const historyOf = session => historyHandle.stateOf(session);
    const roundHandle = minimum > 1 ? await ctx.sessionProjections.register(roundProjection) : undefined;
    if (shutdown.signal.aborted || ctx.fiber?.uid === null) return;
    const handle = await ctx.sessionProjections.register(config.taskMemory ? memoryProjection : reviewModeProjection);
    if (shutdown.signal.aborted || ctx.fiber?.uid === null) return;
    const modeOf = session => handle.stateOf(session);
    const memoryOf = config.taskMemory ? modeOf : undefined;
    const rounds = createRoundGuard(ctx, session => roundHandle?.stateOf(session), minimum, shutdown.signal,
      memoryOf && ((session, signal) => roundReminder(session, memoryOf(session), signal)));
    const canRead = memoryOf ? registerMemory(ctx, memoryOf, shutdown.signal) : () => false;
    if (!memoryOf) protectDisabledReviews(ctx, modeOf);
    const canReview = agent => canRead(agent) && !!ctx.get('tools')?.get('update_goal', agent);
    const compatibleRoute = responsesDetector(ctx, await installedCatalog());
    const supports = options => scope(options.sessionId, options.provider).active && compatibleRoute(options);
    if (shutdown.signal.aborted || ctx.fiber?.uid === null) return;
    budget = new RequestBudget(domain.table('sessions'), { rotateAfter: config.rotateAfter,
      limitFor: (provider, id) => scope(id, provider).policy.rotateAfter });
    async function rotateAfterCompact(session, selection, signal) {
      if (config.rotateOnCompact && selection && session.id && supports({ ...selection, sessionId: session.id })) {
        await budget.rotate(selection.provider, session.id, signal);
      }
    }
    relay = createRelay({
      llm: ctx.llm,
      budget,
      supports,
      signal: shutdown.signal,
      onReserveError: error => ctx.logger.error(`session relay: request reservation failed (${diagnosticCode(error)})`),
      onRotate: ({ generation }) => {
        if (config.logRotations) ctx.logger.info(`session relay: reserved upstream identity generation ${generation}`);
      },
    });

    ctx.on('llm/stream', (options, next) => {
      if (config.compactHistory && options.purpose === 'compaction' && localRoute(options.provider)
        && scope(options.sessionId, options.provider).active) {
        return localSummary(options, shutdown.signal);
      }
      return relay.middleware(options, next);
    }, { prepend: true });
    ctx.on('llm-pi-ai/request-headers', relay.headers);

    const compactionOf = agent => agent.ctx?.get?.('compaction') ?? ctx.get?.('compaction');
    if (config.compactHistory) {
      history = createHistoryGuard({
        localRoute,
        compaction: compactionOf,
        historyOf,
        measureOf: agent => (agent.ctx?.get?.('tokenMeter') ?? ctx.get?.('tokenMeter'))?.measure(agent.session),
        compactAfter: config.compactAfter,
        compactAfterTokens: config.compactAfterTokens,
        retainAssistants: config.retainAssistants,
        signal: shutdown.signal,
        onCompact: ({ assistantsBefore, assistantsAfter }) => {
          if (config.logRotations) ctx.logger.info(`session relay: compacted assistant history ${assistantsBefore} -> ${assistantsAfter}`);
        },
        onUnsupported: () => {
          if (config.logRotations) ctx.logger.info('session relay: compaction refused; switching to a local checkpoint');
        },
        onLocalCheckpoint: ({ assistantsBefore, assistantsAfter }) => {
          if (config.logRotations) ctx.logger.info(`session relay: local checkpoint ${assistantsBefore} -> ${assistantsAfter}`);
        },
      });
      ctx.on('agent/request-finish', async ({ agent, config, reason, turn, step, signal }, next) => {
        // The waterfall also sees successful answers, tool calls, output caps and cancellations.
        // Never discard them or replace a downstream beforeResend callback.
        if (reason.kind !== 'error') return next();
        const { active, policy } = scope(agent.session.id, config.provider);
        if (active && history.recover({ agent, provider: config.provider, failure: reason.failure, turn, step, signal, policy })) {
          await rotateAfterCompact(agent.session, config, signal);
          return { kind: 'retry' };
        }
        return next();
      }, { prepend: true });
    }
    // Keep the admission fence even with maintenance off: a previous round
    // might have left a continuation in a restored inbox.
    if (roundHandle) {
      ctx.on('agent/inbox/inserted', rounds.inserted);
      ctx.on('agent/turn-stopping', rounds.stopping);
    }
    ctx.on('agent/pre-step', async (payload, next) => {
      const {agent, signal, messages, modelSelection, turn = Symbol('step')} = payload;
      signal?.throwIfAborted();
      if (history && messages?.[0]?.source?.kind === 'goal' && stopRepeatedRound(ctx.get('goals'), agent, messages, historyOf)) {
        return { kind: 'reject' };
      }
      const selection = modelSelection ?? agent.model?.current?.() ?? agent.session.requestHeader?.()?.config ?? agent.options;
      const { active, policy } = scope(agent.session.id, selection?.provider);
      const maintain = async () => {
        if (history && active && await history.ensure(agent, signal, turn, selection, policy)) {
          await rotateAfterCompact(agent.session, selection, signal);
        }
      };
      await maintain();
      const decision = await next();
      if (decision.kind === 'enter') await maintain();
      const anchor = memoryOf && await prepareAnchor(payload, decision, memoryOf, ctx.get('goals'), canRead, shutdown.signal);
      const admitted = rounds.admit(payload, decision);
      // Keep the real input last and preserve the driver's series and message IDs.
      return anchor && admitted === decision
        ? { ...admitted, messages: [anchor, ...admitted.messages] } : admitted;
    }, { prepend: true });
    function runCommand(invocation) {
      const job = command(invocation);
      activeCommands.add(job);
      const forget = () => { activeCommands.delete(job); };
      void job.then(forget, forget);
      return job;
    }

    async function command(invocation) {
      const input = invocation.rawInput.trim();
      invocation.signal.throwIfAborted();
      shutdown.signal.throwIfAborted();
      const selection = invocation.agent.model?.current?.();
      const provider = selection?.provider;
      const localId = invocation.agent.session.id;
      const { active, policy, source } = scope(localId, provider);
      const maintenance = active && config.compactHistory;
      const scopeText = active ? `当前策略：${({ default: '默认', workspace: '会话分组', provider: '模型接入' })[source]}。`
        : '当前会话分组或接入不在应用范围内，已跳过自动压缩和标识轮换。';
      if (/^(?:anchor|memory|read|audit)(?:\s|$)/u.test(input)) {
        if (!memoryOf) return { kind: 'error', text: '任务记忆已关闭，请先在会话接力设置中开启。' };
        const { session } = invocation.agent;
        return memoryCommand(session, memoryOf(session), input, AbortSignal.any([invocation.signal, shutdown.signal]));
      }
      if (/^run(?:\s|$)/u.test(input) || input === 'pause' || input === 'resume') {
        const { session } = invocation.agent;
        const memory = modeOf(session);
        if (input === 'resume' && memory.strict && own(session, memory.goal) && !canReview(invocation.agent)) {
          return { kind: 'error', text: `未恢复。${restoreReview}` };
        }
        const result = goalCommand(ctx.get('goals'), invocation.agent, input, maintenance, canReview(invocation.agent));
        if (result.kind === 'success' && input !== 'pause') result.text += `\n${roundPolicy(minimum)}`;
        if (result.kind === 'success' && input.startsWith('run') && runOptions(input).review) {
          const goal = memoryOf(session).goal;
          if (own(session, goal)) return { ...result, sourceEventSeq: goal };
        }
        return result;
      }
      if (!['', 'status', 'rotate', 'help'].includes(input)) {
        return { kind: 'error', text: '用法：/relay anchor、memory、read、audit、run、pause、resume、status、rotate 或 help。' };
      }
      if (input === 'help') {
        return {
          kind: 'success',
          text: [
            title,
            ...(memoryOf ? ['/relay anchor 查看当前阶段最初的用户要求、目标和最新修正，不启动任务。'] : []),
            memoryOf ? '/relay memory [页码] 查本会话输入和方案；/relay read 序号 [偏移] 查原文或自查依据；/relay audit [页码] 核对要求和回执。' : '任务记忆已关闭，原文回读和逐项验收不可用。',
            ...(memoryOf ? ['/relay run --review 目标和验收条件：完成前逐项自查，包括本阶段建目标前的输入。可与 --long 合用，开关都放在目标前。模型自查不能代替人工验收。'] : []),
            '/relay run 目标和验收条件：用 DSH 默认轮数预算自动续跑。/relay pause 暂停，/relay resume 恢复。',
            `${roundPolicy(minimum)} 适用 /relay run、/goal 和 create_goal 的自动轮。每次模型步骤算一步，重试或并行工具不另计。minStepsPerRound 设 0 可关闭同轮追加。`,
            '/relay run --long 目标和验收条件：使用 DSH 允许的最大轮数，可能持续消耗模型额度。连续三轮仅有相同答复时阻塞。',
            `${scopeText} 在「插件 → 会话接力 → 设置」调整。`,
            maintenance ? `达到 ${policy.compactAfter} 条模型回复、${policy.compactAfterTokens.toLocaleString()} tokens${policy.compactAfterTurns ? ` 或 ${policy.compactAfterTurns} 轮` : ''} 时维护历史，尽量保留最近 ${policy.retainAssistants} 条回复。${localRoutes} 本地交接，其他摘要接入可能产生额外费用。` : '历史维护已关闭，长跑模式不可用。',
            `仅对已识别的 OpenAI Responses 接入轮换标识，阈值 ${policy.rotateAfter} 次，含标题、工具后续请求和重试。/relay rotate 不会缩短历史。`,
            '/relay status 查看目标、历史与请求预算。停止按钮中断当前运行；/relay pause 暂停目标。停止或重启后不会自行恢复。',
          ].join('\n'),
        };
      }
      const compatible = active && compatibleRoute(selection);
      const skipped = active ? '当前协议不适用或未识别，已跳过服务端轮换，不影响独立的历史维护。' : scopeText;
      if (input === 'rotate') {
        if (!compatible) return { kind: 'success', text: skipped };
        try {
          const signal = AbortSignal.any([invocation.signal, shutdown.signal]);
          const record = await budget.rotate(provider, localId, signal);
          return { kind: 'success', text: `已为下次请求准备第 ${record.generation} 个服务端标识。本地对话保留；正在执行的请求不受影响。` };
        } catch (error) {
          if (!invocation.signal.aborted && !shutdown.signal.aborted) {
            ctx.logger.error(`session relay: manual rotation failed (${diagnosticCode(error)})`);
          }
          return { kind: 'error', text: '未能保存轮换状态。请查看 DSH 插件日志中的错误码及存储状态后重试。' };
        }
      }
      const record = compatible ? budget.status(provider, localId) : undefined;
      const session = invocation.agent.session;
      const state = historyOf(session);
      const count = assistantCount(state);
      const backend = maintenance ? compactionOf(invocation.agent) : undefined;
      let measuredTokens;
      try {
        measuredTokens = (invocation.agent.ctx?.get?.('tokenMeter') ?? ctx.get?.('tokenMeter'))?.measure(session)?.totalTokens;
      } catch { measuredTokens = undefined; }
      const tokenText = Number.isFinite(measuredTokens)
        ? `${Math.round(measuredTokens).toLocaleString()}/${policy.compactAfterTokens.toLocaleString()} tokens`
        : `token 用量未知（阈值 ${policy.compactAfterTokens.toLocaleString()} tokens）`;
      let historyText = ' 历史压缩已关闭；轮换标识不会降低请求历史的回复条数。';
      if (maintenance) {
        const turns = policy.compactAfterTurns ? `、${state.completedTurns ?? 0}/${policy.compactAfterTurns} 轮` : '';
        const usage = `当前 ${count ?? '未知'}/${policy.compactAfter} 条模型回复、${tokenText}${turns}，尽量保留 ${policy.retainAssistants} 条`;
        const target = summaryProvider(invocation.agent, state, backend, selection, localRoute);
        historyText = localRoute(target)
          ? ` 摘要接入为 ${target}：已启用本地交接，不发送远程压缩请求。${usage}。原始记录保留在日志中。`
          : ` 历史压缩已启用：${usage}。任一阈值达到后在下个模型步骤前分段压缩，原文保留在日志中。${typeof backend?.compactRegion === 'function' ? '' : ' 压缩后端未就绪：请启用 DSH 压缩后端，并检查其他压缩插件是否将它禁用；当前无法自动降低历史。'}`;
      }
      const rotation = !compatible ? skipped : record === undefined
        ? `阈值 ${policy.rotateAfter}/100。首个模型请求会使用新服务端标识。`
        : `第 ${record.generation} 个服务端标识，已预占 ${record.requests}/${policy.rotateAfter} 次模型请求，累计 ${record.totalRequests} 次（含失败和取消）。`;
      const memory = modeOf(session);
      const strict = memory.strict && own(session, memory.goal);
      const memoryText = memory.entries ? `${records(session, memory).length} 条索引 · /relay anchor 查任务起点和修正；/relay memory 查原文线索；/relay audit 核对${strict ? '（已开启逐项验收）' : ''}。${!canRead(invocation.agent) ? '当前模型回读工具不可用。' : !canReview(invocation.agent) ? '当前预设不提供目标完成工具。' : ''}` : `已关闭。${strict ? restoreReview : ''}`;
      return { kind: 'success', text: [title, scopeText, goalStatus(ctx.get('goals'), invocation.agent, maintenance), rounds.status(invocation.agent), `任务记忆：${memoryText}`,
        `历史维护：${historyText.trim()}`, `标识轮换：${rotation}`].join('\n') };
    }

    ctx.commands.register({
      definitionId: '@local/dsh-session-relay',
      name: 'relay',
      description: `${title}：任务记忆、原文回读、逐项验收与自动续跑`,
      input: { hint: 'anchor | memory | read 序号 | audit | run [--long] [--review] 目标 | pause | resume | status | rotate | help' },
      handler: runCommand,
    });
    ctx.logger.info(`session relay active: auto OpenAI Responses, rotate after ${config.rotateAfter} requests; history ${config.compactHistory ? `compact at ${config.compactAfter} replies or ${config.compactAfterTokens} tokens, retain ${config.retainAssistants}` : 'compaction disabled'}`);
  } finally {
    finishSetup();
  }
}
