import { z } from 'zod';
import { applyLocalCheckpoint, isLocalProvider } from './checkpoint.js';

export const DEFAULT_COMPACT_AFTER = 90;
export const DEFAULT_COMPACT_AFTER_TOKENS = 200_000;
export const DEFAULT_RETAIN_ASSISTANTS = 20;
// A summary request must itself remain below the gateway's 100-assistant cap.
export const MAX_SUMMARY_ASSISTANTS = 80;

const surfaceTypes = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result']);
export const historyProjection = {
  key: 'sessionRelayHistory',
  stateVersion: 3,
  stateSchema: z.object({
    nodes: z.array(z.object({ seq: z.number().int().min(0), type: z.string(), calls: z.number().int().min(0) })),
    assistants: z.number().int().min(0),
    completedTurns: z.number().int().nonnegative(),
    hasReply: z.boolean(),
    answered: z.object({ provider: z.string(), model: z.string() }).optional(),
  }),
  init: () => ({ nodes: [], assistants: 0, completedTurns: 0, hasReply: false }),
  apply(state, event) {
    // One tool chain can produce many replies. Count a closed turn only
    // once, and reset its clock only when history actually shrinks.
    if (event.type === 'turn/start' && state.hasReply) return { ...state, hasReply: false };
    if (event.type === 'turn/end' && state.hasReply) {
      return { ...state, completedTurns: state.completedTurns + 1, hasReply: false };
    }
    if (!surfaceTypes.has(event.type)) return state;
    const node = { seq: event.seq, type: event.type,
      calls: event.type === 'assistant/message' ? event.data.message.content.filter(block => block.type === 'tool-call').length : 0 };
    let nodes;
    if (event.surfaceOp === 'append') nodes = [...state.nodes, node];
    else if (event.surfaceOp?.op === 'replace') {
      const start = state.nodes.findIndex(item => item.seq === event.surfaceOp.startSeq);
      const end = state.nodes.findIndex(item => item.seq === event.surfaceOp.endSeq);
      if (start < 0 || end < start) throw new Error('Session relay found an invalid history replacement');
      nodes = [...state.nodes.slice(0, start), node, ...state.nodes.slice(end + 1)];
    } else throw new Error('Session relay found an invalid history surface operation');
    // The native summarizer uses the last answer even if a later request
    // switched models and failed, or a replacement hid that answer.
    const source = event.type === 'assistant/message' ? event.data.message.source : undefined;
    const answered = source?.provider && source.model ? { provider: source.provider, model: source.model } : state.answered;
    const assistants = nodes.filter(item => item.type === 'assistant/message').length;
    return { nodes, assistants, completedTurns: assistants < state.assistants ? 0 : state.completedTurns ?? 0,
      hasReply: !!state.hasReply || (event.type === 'assistant/message' && !event.data.interrupted && event.surfaceOp === 'append'),
      ...(answered && { answered }) };
  },
};

export function validateHistoryPolicy(compactAfter = DEFAULT_COMPACT_AFTER, retainAssistants = DEFAULT_RETAIN_ASSISTANTS,
  compactAfterTokens = DEFAULT_COMPACT_AFTER_TOKENS) {
  if (!Number.isSafeInteger(compactAfter) || compactAfter < 2 || compactAfter > 99) {
    throw new TypeError('compactAfter must be an integer between 2 and 99');
  }
  if (!Number.isSafeInteger(retainAssistants) || retainAssistants < 0 || retainAssistants >= compactAfter) {
    throw new TypeError('retainAssistants must be an integer below compactAfter');
  }
  if (!Number.isSafeInteger(compactAfterTokens) || compactAfterTokens < 1 || compactAfterTokens > 10_000_000) {
    throw new TypeError('compactAfterTokens must be an integer between 1 and 10000000');
  }
  return { compactAfter, compactAfterTokens, retainAssistants };
}

export function assistantCount(state) { return state.assistants; }

// Bound failed summary calls per check, independently of successful batches.
export const MAX_SHRINK_FAILURES = 3;

/** Enumerate disjoint old regions; never cross an instruction or split a tool unit. */
export function selectHistoryRanges(state, policy = {}, measurement, force = false) {
  const { compactAfter, compactAfterTokens, retainAssistants } = validateHistoryPolicy(
    policy.compactAfter, policy.retainAssistants, policy.compactAfterTokens,
  );
  const total = state.assistants;
  const tokenPressure = Number.isFinite(measurement?.totalTokens) && measurement.totalTokens >= compactAfterTokens;
  if (!force && total < compactAfter && !tokenPressure) return [];
  if (total <= retainAssistants) return [];
  if (measurement !== undefined && (!Array.isArray(measurement?.nodes) || measurement.nodes.length !== state.nodes.length
    || measurement.nodes.some((node, index) => node.seq !== state.nodes[index].seq
      || !Number.isFinite(node.tokens) || node.tokens < 0))) {
    throw new Error('Session relay token measurement does not match the current history surface');
  }
  const oldAssistants = total - retainAssistants;
  const maxAssistants = Math.min(MAX_SUMMARY_ASSISTANTS, compactAfter - 1, oldAssistants);
  const ranges = [];
  let seenAssistants = 0;
  let pendingCalls = 0;
  let unitStart;
  let unitAssistants = 0;
  let chunk;
  function flush() {
    if (chunk === undefined) return;
    const nodes = state.nodes.slice(chunk.start, chunk.end + 1);
    ranges.push({ start: nodes[0].seq, end: nodes.at(-1).seq, assistants: chunk.assistants,
      assistantsBefore: total, seqs: nodes.map(node => node.seq), order: chunk.start,
      ...(measurement === undefined ? {} : {
        prices: measurement.nodes.slice(chunk.start, chunk.end + 1).map(node => node.tokens),
        tokens: measurement.nodes.slice(chunk.start, chunk.end + 1).reduce((sum, node) => sum + node.tokens, 0),
      }) });
    chunk = undefined;
  }
  for (let index = 0; index < state.nodes.length; index++) {
    const node = state.nodes[index];
    if (node.type === 'assistant/message') {
      if (seenAssistants >= oldAssistants) break;
      seenAssistants++;
    }
    if (node.type === 'system/message' || node.type === 'developer/message') {
      flush();
      unitStart = undefined;
      unitAssistants = 0;
      // Keep global pendingCalls: a tool unit straddling this barrier is excluded.
      continue;
    }
    if (unitStart === undefined && pendingCalls === 0) unitStart = index;
    if (node.type === 'assistant/message') {
      if (unitStart !== undefined) unitAssistants++;
      pendingCalls += node.calls;
    } else if (node.type === 'tool/result') {
      pendingCalls--;
      if (pendingCalls < 0) throw new Error('Session relay found an orphan tool result');
    }
    if (unitStart === undefined || unitAssistants === 0 || pendingCalls !== 0
      || !['assistant/message', 'tool/result'].includes(node.type)) continue;
    if (unitAssistants > maxAssistants) flush();
    else {
      if (chunk !== undefined && chunk.assistants + unitAssistants > maxAssistants) flush();
      chunk ??= { start: unitStart, end: index, assistants: 0 };
      chunk.end = index;
      chunk.assistants += unitAssistants;
      if (chunk.assistants === maxAssistants) flush();
    }
    unitStart = undefined;
    unitAssistants = 0;
  }
  flush();
  // Under count pressure alone, prefer a region that finishes the job in one
  // call. DSH 0.4 quotes can otherwise make a short, already summarized span
  // look more expensive than a full batch and force another paid summary.
  const needed = tokenPressure ? 0 : total - compactAfter + 1;
  return ranges.sort((a, b) => Number(b.assistants >= needed) - Number(a.assistants >= needed)
    || (b.tokens ?? b.assistants) - (a.tokens ?? a.assistants) || a.order - b.order);
}

export function selectHistoryPrefix(state, policy = {}, measurement) {
  const ranges = selectHistoryRanges(state, policy, measurement);
  const validated = validateHistoryPolicy(policy.compactAfter, policy.retainAssistants, policy.compactAfterTokens);
  const tokenPressure = Number.isFinite(measurement?.totalTokens) && measurement.totalTokens >= validated.compactAfterTokens;
  if (ranges.length === 0 && (state.assistants >= validated.compactAfter || tokenPressure)) {
    throw new Error('Session relay cannot find a closed tool-pair boundary in the history that can be safely replaced without crossing system/developer instructions or the protected recent tail. Original history was preserved and this step was stopped.');
  }
  return ranges[0];
}

// Cordis rc.5 creates a fresh traceable proxy for every service read. Its
// exported cordis.original symbol exposes the stable provision without changing
// the receiver used for method calls (which must remain the traceable proxy).
function serviceIdentity(service) { return service?.[Symbol.for('cordis.original')] ?? service; }

// Mirror BasicCompactionEngine's summary route, not the next chat selection.
// An empty per-model override explicitly restores the conversation route.
export function summaryProvider(agent, state, engine, selection, localRoute = isLocalProvider) {
  const route = state.answered ?? agent.session.requestHeader?.()?.config ?? agent.options ?? selection;
  const policy = engine?.config?.modelPolicies?.find(item => item.provider === route?.provider && item.model === route?.model);
  const explicit = policy?.summarizationProvider ?? engine?.config?.summarizationProvider;
  // On a switch to a local route with no explicit summary override prefer a local
  // checkpoint, even before the new provider has produced its first answer.
  return explicit || (localRoute(selection?.provider) ? selection.provider : route?.provider);
}

function summaryContextKey(agent, state) {
  const header = agent.session.requestHeader?.();
  const config = header?.config ?? agent.options;
  const head = state.nodes[0];
  return JSON.stringify([config?.provider, config?.model,
    head?.type === 'system/message' ? head.seq : null, header?.tools]);
}

function sameSurface(state, measurement, otherState, otherMeasurement) {
  return state.nodes.length === otherState.nodes.length
    && state.nodes.every((node, index) => node.seq === otherState.nodes[index].seq)
    && (measurement === undefined ? otherMeasurement === undefined : otherMeasurement !== undefined
      && measurement.nodes.length === otherMeasurement.nodes.length
      && measurement.nodes.every((node, index) => node.seq === otherMeasurement.nodes[index].seq
        && node.tokens === otherMeasurement.nodes[index].tokens));
}

// This exact rc.5 error has no stable code. Never recover network, cancellation,
// changed-surface, truncation or commit failures as if they were a size rejection.
function isShrinkFailure(error) {
  return error instanceof Error
    && /^summary is not smaller than the shadowed content \(\d+ estimated framed tokens >= \d+\)$/.test(error.message);
}

// pi-ai flattens the HTTP response into LlmError.message. Match the actual
// summary provider, not the selected chat model (the two can differ).
function isUnsupportedCompaction(error, provider, localRoute) {
  if (error?.code !== 'INVALID_REQUEST' || typeof error.message !== 'string'
    || (error.status != null && error.status !== 400)) return false;
  const match = /^(\S+) API error \(400\):/.exec(error.message);
  if (!match || !localRoute(match[1]) || (provider && match[1] !== provider)) return false;
  try {
    const body = JSON.parse(error.message.slice(match[0].length));
    const detail = body?.error ?? body;
    if (detail?.code !== 'invalid_request_error' || typeof detail.message !== 'string') return false;
    return /^本站不支持上下文压缩(?:[，,。]|$)/u.test(detail.message)
      || /^Context compaction is not supported(?:\.(?:\s|$)|$)/u.test(detail.message);
  } catch { return false; }
}

/** Commit to the session surface, never rewrite the main request on the wire. */
export function createHistoryGuard({ compaction, historyOf, measureOf = () => undefined, compactAfter,
  compactAfterTokens, retainAssistants, signal: shutdownSignal, onCompact = () => {}, onUnsupported = () => {},
  onLocalCheckpoint = () => {}, localRoute = isLocalProvider }) {
  const defaults = validateHistoryPolicy(compactAfter, retainAssistants, compactAfterTokens);
  const active = new Set();
  const inFlight = new WeakMap();
  const rejected = new WeakMap();
  const recovered = new WeakMap();

  function commitLocal(session, range, signal) {
    const generation = session.surface.replaceGeneration;
    const checkpoint = applyLocalCheckpoint(session, range, signal);
    signal?.throwIfAborted();
    const remaining = assistantCount(historyOf(session));
    if (session.surface.replaceGeneration <= generation || remaining >= range.assistantsBefore) {
      throw new Error('Session relay local checkpoint made no durable progress; the oversized request was not sent.');
    }
    onLocalCheckpoint({ assistantsBefore: range.assistantsBefore, assistantsAfter: remaining, seq: checkpoint.seq });
  }

  // A previous checkpoint can itself occur in an ordinary failed request.
  // Give DSH permission to rederive ONE request only after a durable reduction.
  function recover({ agent, provider, turn, step, failure, signal, policy = defaults }) {
    const { session } = agent;
    if (!localRoute(provider) || signal.aborted || shutdownSignal?.aborted || inFlight.has(session)) return false;
    const unsupported = isUnsupportedCompaction(failure, provider, localRoute);
    if (!unsupported && (failure.code !== 'CONTEXT_WINDOW_EXCEEDED' || compaction(agent)?.compactIfNeeded)) return false;
    const key = `${turn}:${step}`;
    if (recovered.get(session) === key) return false;
    const state = historyOf(session);
    const measurement = measureOf(agent);
    if (state.assistants < 2 || !Number.isFinite(measurement?.totalTokens)) return false;
    const retainAssistants = Math.min(policy.retainAssistants, Math.max(1, Math.floor(state.assistants / 2)));
    const [range] = selectHistoryRanges(state, { ...policy, retainAssistants }, measurement, true);
    if (!range || range.tokens < 512) return false;
    recovered.set(session, key);
    commitLocal(session, range, signal);
    return !shutdownSignal?.aborted && !signal.aborted && measureOf(agent)?.totalTokens < measurement.totalTokens;
  }

  function ensure(agent, callerSignal, turn, selection, policy = defaults) {
    const signal = shutdownSignal === undefined ? callerSignal
      : callerSignal === undefined ? shutdownSignal : AbortSignal.any([callerSignal, shutdownSignal]);
    if (signal?.aborted) return Promise.reject(signal.reason);
    const pending = inFlight.get(agent.session);
    if (pending) return waitFor(pending, signal);
    const operation = compact(agent, signal, turn, selection, policy);
    inFlight.set(agent.session, operation);
    active.add(operation);
    const retire = () => {
      active.delete(operation);
      if (inFlight.get(agent.session) === operation) inFlight.delete(agent.session);
    };
    void operation.then(retire, retire);
    return operation;
  }

  function waitFor(operation, signal) {
    if (signal === undefined) return operation;
    return new Promise((resolve, reject) => {
      const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      void operation.then(value => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      }, error => {
        signal.removeEventListener('abort', abort);
        reject(error);
      });
    });
  }

  async function compact(agent, signal, turn, selection, policy) {
    let replacements = 0;
    let failures = 0;
    let lastError;
    for (;;) {
      signal?.throwIfAborted();
      const state = historyOf(agent.session);
      const measurement = measureOf(agent);
      const tokenPressure = Number.isFinite(measurement?.totalTokens)
        && measurement.totalTokens >= policy.compactAfterTokens;
      const turnPressure = policy.compactAfterTurns > 0 && state.completedTurns >= policy.compactAfterTurns;
      const hardPressure = state.assistants >= policy.compactAfter || tokenPressure;
      if (!hardPressure && !turnPressure) return replacements;
      const engine = compaction(agent);
      // When token pressure remains after the configured recent tail, shrink
      // the protected tail geometrically, never below one assistant reply.
      // This lets a high-token short conversation compact instead of no-oping
      // just because it has fewer replies than retainAssistants.
      const effectivePolicy = tokenPressure || turnPressure ? {
        ...policy,
        retainAssistants: Math.min(policy.retainAssistants, policy.compactAfter - 1,
          Math.max(1, Math.floor(state.assistants / 2))),
      } : policy;
      const ranges = selectHistoryRanges(state, effectivePolicy, measurement, turnPressure);
      // Never block a short conversation on a turn preference alone.
      if (!ranges.length && !hardPressure) return replacements;
      if (ranges.length === 0) selectHistoryPrefix(state, effectivePolicy, measurement); // precise boundary diagnostic
      const contextKey = summaryContextKey(agent, state);
      const identity = serviceIdentity(engine);
      let cache = rejected.get(agent.session);
      if (!cache || cache.engine !== identity || cache.contextKey !== contextKey) {
        cache = { engine: identity, contextKey, errors: new Map() };
        rejected.set(agent.session, cache);
      }
      const local = localRoute(summaryProvider(agent, state, engine, selection, localRoute))
        || (cache.unsupported && cache.unsupportedTurn === turn);
      if (local) {
        commitLocal(agent.session, ranges[0], signal);
        replacements++;
        continue;
      }
      if (typeof engine?.compactRegion !== 'function') {
        throw new Error('Session relay needs the DSH compaction backend to reduce assistant history before the gateway limit. Enable the compaction backend, then continue in this conversation.');
      }
      const keyOf = range => JSON.stringify([range.seqs, range.prices ?? null]);
      const currentKeys = new Set(ranges.map(keyOf));
      for (const key of cache.errors.keys()) if (!currentKeys.has(key)) cache.errors.delete(key);
      const range = ranges.find(candidate => !cache.errors.has(keyOf(candidate)));
      if (range === undefined || failures >= MAX_SHRINK_FAILURES) {
        const reason = range === undefined
          ? 'Every available safe history region was already rejected for producing a summary that was not smaller.'
          : `The per-check limit of ${MAX_SHRINK_FAILURES} failed summary attempts was reached.`;
        throw new Error(`Session relay could not produce a smaller summary. ${reason} Original history was preserved for failed regions; no oversized request was sent.`,
          { cause: lastError ?? cache.errors.values().next().value });
      }
      const generation = agent.session.surface.replaceGeneration;
      try {
        await engine.compactRegion(range.start, range.end, agent, signal);
      } catch (error) {
        signal?.throwIfAborted();
        const unsupported = isUnsupportedCompaction(error, undefined, localRoute);
        if (!unsupported && !isShrinkFailure(error)) throw error;
        // A failed transaction adds log markers. Only surface, route and prices
        // identify unchanged input; the overall log revision necessarily changes.
        if (agent.session.surface.replaceGeneration !== generation || serviceIdentity(compaction(agent)) !== identity
          || summaryContextKey(agent, historyOf(agent.session)) !== contextKey
          || !sameSurface(state, measurement, historyOf(agent.session), measureOf(agent))) throw error;
        if (unsupported) {
          cache.unsupported = true;
          cache.unsupportedTurn = turn;
          onUnsupported();
          continue;
        }
        cache.errors.set(keyOf(range), error);
        lastError = error;
        failures++;
        continue;
      }
      signal?.throwIfAborted();
      const remaining = assistantCount(historyOf(agent.session));
      if (agent.session.surface.replaceGeneration <= generation || remaining >= range.assistantsBefore) {
        throw new Error('Session relay compaction made no durable progress; the oversized request was not sent.');
      }
      replacements++;
      onCompact({ assistantsBefore: range.assistantsBefore, assistantsAfter: remaining });
    }
  }

  return { ensure, recover, async drain() { await Promise.allSettled([...active]); } };
}
