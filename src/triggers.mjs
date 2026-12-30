// allow: SIZE_OK — single replayable state machine with one shared transition boundary.
// Pure, JSON-serializable detector state. Persist `state` with the job ledger;
// restore with createTriggerState({ snapshot }) on reload/compaction. The caller
// supplies lifecycle signals and decides whether/how to deliver returned triggers.
import { createHash } from 'node:crypto';

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item) ?? 'null').join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .filter(key => value[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function operationKey(logicalTool, effectiveCwd, args) {
  return canonicalJson({ logical_tool: logicalTool, effective_cwd: effectiveCwd, args });
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
const code = value => (typeof value === 'string' && value.trim() !== '') ||
  (typeof value === 'number' && Number.isFinite(value));

// Never inspect content/details text. exit_code=0 is authoritative success,
// including when misleading prose or an inconsistent isError accompanies it.
export function classifyOutcome(event) {
  const data = object(event.structuredContent);
  if (data.cancelled === true || data.status === 'cancelled') {
    return { outcome: 'cancelled', error_class: null };
  }
  if (Number.isSafeInteger(data.exit_code)) {
    return data.exit_code === 0
      ? { outcome: 'success', error_class: null }
      : { outcome: 'failure', error_class: `exit:${data.exit_code}` };
  }
  let errorClass;
  if (data.timed_out === true || data.timeout === true || data.status === 'timed_out') errorClass = 'timeout';
  else if (code(object(data.error).code)) errorClass = String(data.error.code);
  else if (code(data.code)) errorClass = String(data.code);
  else if (event.isError === true) errorClass = 'tool_error';
  if (errorClass) return { outcome: 'failure', error_class: errorClass };
  return { outcome: event.isError === false ? 'success' : 'unknown', error_class: null };
}

export function createTriggerState({ active = false, snapshot } = {}) {
  return {
    active, progress_revision: 0, completion_covered_revision: null,
    finish_intent_revision: null, predecessor: null, calls: {},
    positive_progress_revision: 0, edit_revision: 0, ...scopeState(),
    ...structuredClone(object(snapshot)),
  };
}

const scopeState = () => ({
  todo_progress: { total: 0, open: 0, completed: 0, final_wave_open: 0 },
  active_background_tasks: [], pending_verifier_fix: false, completion_stage: 'none',
  task_runs: {}, retries: {}, negative_work: {}, rejects: {}, reject_streak: [], human_review_count: 0,
  stalled_calls: [], idle_turns: 0, guard_notice: false, stall_reported: false,
});
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const count = value => Number.isSafeInteger(value) && value >= 0;
const knownVerdicts = new Set(['needs-fix', 'needs_fix', 'reject', 'rejected', 'confirmed', 'needs-human-review']);

export function parseVerifierEnvelope(raw) {
  let data = raw;
  if (typeof raw === 'string') {
    const fenced = /^```json\s+([\s\S]*?)\s*```$/i.exec(raw.trim());
    try { data = JSON.parse(fenced?.[1] ?? raw); }
    catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }
  const review = data?.AdversarialVerify;
  const gate = data?.FinalGate;
  if (review && gate != null) return null;
  if (knownVerdicts.has(review?.verdict)) return { kind: 'AdversarialVerify', verdict: review.verdict };
  const verdict = gate?.verdict ?? data?.verdict;
  if ((gate === true || text(gate) || gate === object(gate)) && ['REJECT', 'APPROVE'].includes(verdict) &&
      (!gate.verdict || !data.verdict || gate.verdict === data.verdict)) return { kind: 'FinalGate', verdict };
  return null;
}

// Keep task metadata, never prompt, description or verifier evidence. A leading
// Todo label is an identifier; text elsewhere is not a work or retry signal.
function taskFacts(raw) {
  const task = object(raw);
  const id = text(task.task_id);
  const epoch = task.notification?.run_epoch ?? task.run_epoch;
  const todo = [task.description, task.task_summary, task.name, task.prompt]
    .map(value => /^Todo\s+(\d+[a-z]?)\b/i.exec(text(value))?.[1]).find(Boolean);
  const item = text(task.work_item_id) ?? (todo ? `todo:${todo.toLowerCase()}` : null);
  const agent = text(task.verifier_id ?? task.verifier ?? task.subagent_type ?? task.category);
  const phase = text(task.phase_kind ?? task.phase);
  const verify = phase === 'verify' || task.verifier_id || task.verifier || agent === 'omo-native-gate-reviewer';
  const envelope = parseVerifierEnvelope(task.final_response ?? task.result ?? task);
  return {
    ...(id ? { task_id: id } : {}),
    ...(count(epoch) ? { run_epoch: epoch } : {}),
    ...(item ? { work_item_id: item } : {}),
    ...(verify ? { verifier_id: agent ?? 'verify' } : {}),
    ...(task.retry === true || task.negative === true || (count(task.attempt) && task.attempt >= 2)
      ? { retry: true } : {}),
    ...(task.run_in_background === true ? { background: true } : {}),
    ...(task.kind === 'revived' || task.revived === true ? { revived: true } : {}),
    ...(text(task.status) ? { status: task.status } : {}),
    ...(envelope ? { envelope } : {}),
  };
}

export const taskTools = new Set(['task', 'task_send', 'task_output']);
const validEpoch = task => [task?.run_epoch, task?.notification?.run_epoch]
  .every(epoch => epoch === undefined || count(epoch));
function taskList(event) {
  if (Array.isArray(event.task_facts)) return event.task_facts.filter(fact => fact === object(fact) && validEpoch(fact));
  const payload = event.type === 'task_updated' ? event.data ?? event.task ?? event
    : event.details ?? event.structuredContent;
  const tasks = payload?.tasks ?? payload?.results ?? [payload?.snapshot ?? payload];
  return Array.isArray(tasks) ? tasks.filter(validEpoch).map(taskFacts) : [];
}

function failure(kind, key, ids) {
  return { kind, source: kind, operation_key: key, error_class: kind, tool_call_ids: ids, count: ids.length };
}

const priority = ['verifier_reject_streak', 'task_retry_loop', 'repeated_failure', 'orchestrator_stall'];
export function selectFailureTrigger(candidates) {
  for (const kind of priority) {
    const winner = candidates.find(candidate => candidate.kind === kind);
    if (winner) return winner;
  }
  return null;
}

function observeStall(state, id, triggers) {
  if (state.stall_reported) return;
  if (id && !state.stalled_calls.includes(id)) state.stalled_calls.push(id);
  if (state.stalled_calls.length < 3 && !(state.guard_notice && state.idle_turns >= 2)) return;
  state.stall_reported = true;
  const key = `stall:${state.positive_progress_revision}`;
  triggers.push(failure('orchestrator_stall', key, state.stalled_calls.length ? [...state.stalled_calls] : [key]));
}

function verifierResult(state, task, triggers) {
  const { verdict } = task.envelope;
  const key = JSON.stringify(task.work_item_id ?? task.task_id);
  const id = JSON.stringify([task.task_id, task.run_epoch]);
  switch (verdict) {
    case 'confirmed':
    case 'APPROVE':
      state.pending_verifier_fix = false;
      state.rejects = {};
      state.reject_streak = [];
      if (task.work_item_id) delete state.negative_work[JSON.stringify(task.work_item_id)];
      for (const [k, retry] of Object.entries(state.retries)) {
        if ((task.work_item_id && retry.item === task.work_item_id) || retry.task_id === task.task_id) {
          delete state.retries[k];
        }
      }
      positive(state);
      break;
    case 'needs-human-review':
      state.human_review_count++;
      state.reject_streak = [];
      break;
    case 'reject':
    case 'rejected':
    case 'needs-fix':
    case 'needs_fix':
    case 'REJECT': {
      state.pending_verifier_fix = true;
      if (task.work_item_id) state.negative_work[key] = true;
      const keyed = state.rejects[key] ??= [];
      if (keyed.length < 3) keyed.push(id);
      if (state.reject_streak.length < 3) state.reject_streak.push(id);
      const pair = keyed.length === 2 ? keyed : state.reject_streak;
      if (pair.length === 2) triggers.push(failure('verifier_reject_streak', key, [...pair]));
      break;
    }
  }
}

function recordRetry(state, task, triggers) {
  const key = task.revived ? JSON.stringify(['revive', task.task_id]) : task.work_key;
  if (!key) return;
  const retry = state.retries[key] ??= { item: task.work_item_id, task_id: task.task_id, ids: [] };
  if (retry.ids.length >= 2) return;
  retry.ids.push(task.tool_call_id);
  if (retry.ids.length === 2) {
    triggers.push({ ...failure('task_retry_loop', key, [...retry.ids]), work_key: task.work_key ?? key });
  }
}

const failedTasks = new Set(['error', 'failed', 'lost', 'timed_out']);
const stoppedTasks = new Set(['completed', 'cancelled', 'interrupted', 'paused', ...failedTasks]);
function applyTask(state, task, triggers) {
  const id = task.task_id;
  const key = JSON.stringify(id);
  const prior = id ? state.task_runs[key] : null;
  const item = task.work_item_id ?? prior?.work_item_id ?? null;
  const verifier = task.verifier_id ?? prior?.verifier_id ?? null;
  const work_key = item ? JSON.stringify([item, verifier ? 'verify' : 'work', verifier]) : null;
  const epoch = task.run_epoch ?? prior?.epoch ?? 0;
  const facts = { ...task, work_item_id: item, work_key, run_epoch: epoch };
  if (task.spawn && item) {
    const itemKey = JSON.stringify(item);
    if (task.retry || (!verifier && state.negative_work[itemKey])) recordRetry(state, facts, triggers);
    if (!verifier) delete state.negative_work[itemKey];
  }
  if (!id || epoch < (prior?.epoch ?? 0)) return;
  // RPC completion may precede the native send receipt. Track accepted
  // revivals separately from status epochs so neither order loses a retry.
  const run = state.task_runs[key] = { ...(prior?.epoch === epoch ? prior : {}),
    work_item_id: item, verifier_id: verifier, epoch, last_revival: prior?.last_revival ?? 0 };
  if (task.spawn) run.last_revival = Math.max(run.last_revival, epoch);
  if (task.send && task.revived && epoch > run.last_revival) {
    run.last_revival = epoch;
    recordRetry(state, facts, triggers);
  }
  const terminal = stoppedTasks.has(task.status) || (!task.status && task.envelope);
  if (!run.terminal && terminal) {
    run.terminal = true;
    state.active_background_tasks = state.active_background_tasks.filter(active => active !== id);
    if (failedTasks.has(task.status)) {
      if (item && !verifier) state.negative_work[JSON.stringify(item)] = true;
      observeStall(state, JSON.stringify([id, epoch]), triggers);
    }
    if (task.status === 'completed' && !task.envelope) positive(state);
  } else if (!run.terminal && (task.background || task.revived || ['running', 'queued', 'pending'].includes(task.status))
      && !state.active_background_tasks.includes(id)) {
    state.active_background_tasks.push(id);
  }
  if (terminal && task.envelope && !run.verified) {
    run.verified = true;
    verifierResult(state, facts, triggers);
  }
}

const terminalBrief = new Set(['done', 'completed', 'finished', 'ready_for_handoff']);
function todoProgress(phases) {
  if (!Array.isArray(phases)) return null;
  const progress = { total: 0, open: 0, completed: 0, final_wave_open: 0 };
  for (const phase of phases) {
    if (!Array.isArray(phase?.tasks)) return null;
    const final = phase.final_wave === true || ['final verification wave', 'final_wave', 'final wave']
      .includes(text(phase.name ?? phase.kind)?.toLowerCase());
    for (const task of phase.tasks) {
      if (!text(task?.status)) return null;
      if (['abandoned', 'cancelled', 'dropped'].includes(task.status)) continue;
      progress.total++;
      if (['done', 'completed'].includes(task.status)) progress.completed++;
      else {
        progress.open++;
        if (final) progress.final_wave_open++;
      }
    }
  }
  return progress;
}

function updateTodo(state, progress) {
  if (!progress || ![progress.total, progress.open, progress.completed, progress.final_wave_open].every(count) ||
      progress.open + progress.completed !== progress.total || progress.final_wave_open > progress.open) return;
  if (progress.completed > state.todo_progress.completed) positive(state);
  state.todo_progress = { ...progress };
}

function completion(state, source) {
  const { total, open, completed, final_wave_open } = state.todo_progress;
  if (state.active_background_tasks.length || open || state.pending_verifier_fix) {
    state.completion_stage = (total && completed / total >= 0.8) ||
      (open && open === final_wave_open) ? 'milestone' : 'none';
    return [];
  }
  if (state.completion_covered_revision === state.progress_revision) return [];
  state.completion_stage = 'pre_closeout';
  return [{ kind: 'completion', source, progress_revision: state.progress_revision }];
}

export const eligible = name => name === 'bash' || name === 'powershell' || /(?:test|check)$/.test(name);
export const editTools = new Set(['edit', 'write', 'apply_patch', 'lsp_rename']);
const errorExcerpt = event => {
  let tail = '';
  for (const part of Array.isArray(event.content) ? event.content : []) {
    if (part?.type !== 'text' || typeof part.text !== 'string') continue;
    tail = [...(tail + (tail ? '\n' : '') + part.text)].slice(-2000).join('');
  }
  return tail;
};

// Fingerprint only an already classified failure. Output can distinguish a
// changed error across edits, never decide whether an operation failed.
function failureKey(event) {
  const error = object(event.structuredContent?.error);
  const normalized = (text(error.message) ?? errorExcerpt(event)).trim().replace(/\s+/g, ' ');
  return createHash('sha256').update(canonicalJson([code(error.code) ? error.code : null, normalized])).digest('hex');
}

// Store one bounded event, not the ever-growing call-id index. The index must
// survive reload for exact dedupe, pending work and late descendant provenance.
export function triggerEvent(event, context = {}) {
  if (!event?.type) return {};
  if (event.type === 'task_updated') return { type: event.type, task_facts: taskList(event) };
  if (event.type === 'todo_state') {
    return { type: event.type, todo_progress: todoProgress(event.phases ?? event.data?.phases) };
  }
  if (event.type === 'tool_call') {
    const input = object(event.input);
    return {
      type: event.type, toolCallId: event.toolCallId, toolName: event.toolName,
      parentToolCallId: event.parentToolCallId ?? null,
      ...(event.toolName === 'brief' ? { brief_status: text(input.status)?.toLowerCase() ?? null } : {}),
      ...(taskTools.has(event.toolName) ? {
        task_inputs: (Array.isArray(input.tasks) ? input.tasks : [input]).map(item => ({
          ...taskFacts(input), ...taskFacts(item), ...(text(input.to) ? { task_id: text(input.to) } : {}),
        })),
      } : {}),
      operation_key: eligible(event.toolName)
        ? operationKey(event.toolName, event.effective_cwd ?? input.cwd ?? context.cwd ?? '', input) : null,
    };
  }
  if (event.type === 'tool_result') {
    const outcome = classifyOutcome(event);
    const callInfo = event.tool_call && typeof event.tool_call === 'object'
      ? triggerEvent({ ...event.tool_call, type: 'tool_call' }, context) : null;
    const toolName = event.toolName ?? callInfo?.toolName;
    return {
      type: event.type, toolCallId: event.toolCallId,
      ...(event.parentToolCallId ?? callInfo?.parentToolCallId
        ? { parentToolCallId: event.parentToolCallId ?? callInfo.parentToolCallId } : {}),
      ...(callInfo ? { tool_call: callInfo } : {}),
      ...(taskTools.has(toolName) || (!toolName && event.details)
        ? { task_facts: taskList(event) } : {}),
      ...(event.details?.phases ? { todo_progress: todoProgress(event.details.phases) } : {}),
      ...(event.details?.goal?.status === 'complete' ? { goal_complete: true } : {}),
      ...(outcome.outcome === 'failure' ? {
        structuredContent: { error: { code: outcome.error_class } },
        normalized_failure_key: failureKey(event),
        content: [{ type: 'text', text: errorExcerpt(event) }],
      } : outcome.outcome === 'success' ? { isError: false }
        : outcome.outcome === 'cancelled' ? { structuredContent: { cancelled: true } } : {}),
    };
  }
  return { type: event.type, ...(event.progress_revision === undefined
    ? {} : { progress_revision: event.progress_revision }) };
}

// One projected event plus the caller's scalar nudger counters. The event
// reconstructs all detector indexes and is safe to persist without a snapshot.
export function triggerDelta(event, context = {}, nudger = {}) {
  const counters = Object.entries(object(nudger)).filter(([name, value]) =>
    name.startsWith('nudger_') && (typeof value === 'boolean' || count(value)));
  return { v: 2, event: triggerEvent(event, context), nudger: Object.fromEntries(counters) };
}

export function applyTriggerDelta(state, delta) {
  const row = object(delta?.delta ?? delta);
  const previous = createTriggerState({ active: true, snapshot: state });
  if (row.v === 2) {
    applyTriggerEvent(previous, row.event);
    for (const [name, value] of Object.entries(object(row.nudger))) {
      if (name.startsWith('nudger_') && (typeof value === 'boolean' || count(value))) previous[name] = value;
    }
    return previous;
  }
  // v1 recorded a full snapshot or a projected event plus post-event summary.
  if (row.event) applyTriggerEvent(previous, row.event);
  const snapshot = row.snapshot ?? row.state ?? (row.calls ? row : null);
  if (!snapshot) return previous;
  if (!row.event) return createTriggerState({ snapshot });
  return { ...previous, ...structuredClone(snapshot) };
}

const resetChain = state => {
  Object.assign(state, scopeState());
  state.predecessor = null;
  // Retain ids to deduplicate redelivery, but invalidate pending old-scope work.
  for (const call of Object.values(state.calls)) call.invalidated = true;
};
const advance = state => { state.progress_revision++; };
function positive(state) {
  state.positive_progress_revision++;
  state.stalled_calls = [];
  state.idle_turns = 0;
  state.guard_notice = false;
  state.stall_reported = false;
}

/**
 * Returns {state, triggers} without mutating either input. Host tool events use
 * toolName/toolCallId/input/parentToolCallId; context.cwd is the session cwd and
 * input.cwd (or event.effective_cwd) is the effective operation cwd.
 *
 * Control events: job_started/job_paused/job_resumed/job_ended,
 * seed_rebound/scope_changed, disposition_accepted, finish_intent, and
 * completion_covered {progress_revision}. Only successful completion consults
 * should send completion_covered, using the revision captured in their dossier.
 */
export function reduceTriggers(previousState, event, context = {}) {
  return applyTriggerEvent(createTriggerState({ snapshot: previousState }), event, context);
}

function registerCall(state, event, context = {}) {
  const id = event.toolCallId;
  if (!text(id) || !text(event.toolName) || Object.hasOwn(state.calls, id)) return;
  const name = event.toolName;
  const parent = text(event.parentToolCallId) && Object.hasOwn(state.calls, event.parentToolCallId)
    ? state.calls[event.parentToolCallId] : null;
  const oracleDescendant = name === 'oracle_consult' ||
    parent?.tool_name === 'oracle_consult' || parent?.oracle_descendant === true;
  const isEligible = !oracleDescendant && !parent?.invalidated && eligible(name);
  const input = object(event.input);
  if (isEligible) {
    // A wrapper's result is not another verification when an eligible
    // underlying tool performs the work. Preserve the pre-wrapper chain.
    for (let ancestor = parent; ancestor; ancestor =
      ancestor.parent_tool_call_id && Object.hasOwn(state.calls, ancestor.parent_tool_call_id)
        ? state.calls[ancestor.parent_tool_call_id] : null) {
      if (ancestor.eligible) {
        ancestor.delegated = true;
        if (state.predecessor?.tool_call_id === ancestor.tool_call_id) {
          state.predecessor = structuredClone(ancestor.predecessor);
        }
      }
    }
  }
  const call = {
    tool_call_id: id, tool_name: name, eligible: isEligible, completed: false,
    parent_tool_call_id: event.parentToolCallId ?? null, oracle_descendant: oracleDescendant,
    invalidated: parent?.invalidated === true,
    ...(name === 'brief' ? { brief_status: event.brief_status ?? triggerEvent(event).brief_status } : {}),
    ...(taskTools.has(name) ? { task_inputs: structuredClone(event.task_inputs ?? triggerEvent(event).task_inputs) } : {}),
    key: isEligible ? event.operation_key ??
      operationKey(name, event.effective_cwd ?? input.cwd ?? context.cwd ?? '', input) : null,
    // Snapshot, never a live link: a concurrent predecessor that fails
    // later must not retroactively make this admission a serial retry.
    predecessor: isEligible && state.predecessor?.outcome === 'failure'
      ? structuredClone(state.predecessor) : null,
  };
  Object.defineProperty(state.calls, id, { value: call, enumerable: true, configurable: true, writable: true });
  if (isEligible) state.predecessor = { tool_call_id: id, outcome: 'pending' };
}

// The ledger owns this state exclusively during replay, so replay can advance
// its call-id index in place instead of cloning the whole index for every entry.
export function applyTriggerEvent(state, raw, context = {}) {
  const event = object(raw);
  if (state.positive_progress_revision === undefined) Object.assign(state, createTriggerState({ snapshot: state }));
  const triggers = [];
  if (event.type === 'job_started') {
    resetChain(state);
    state.active = true;
    state.completion_covered_revision = null;
    state.finish_intent_revision = null;
  } else if (event.type === 'job_paused') {
    state.active = false;
  } else if (event.type === 'job_resumed') {
    state.active = true;
  } else if (event.type === 'job_ended') {
    resetChain(state);
    advance(state);
    state.active = false;
  } else if (state.active) {
    if (event.type === 'seed_rebound' || event.type === 'scope_changed') {
      resetChain(state);
      advance(state);
    } else if (event.type === 'disposition_accepted') {
      advance(state);
    } else if (event.type === 'completion_covered') {
      state.completion_covered_revision = event.progress_revision;
    } else if (event.type === 'finish_intent') {
      state.finish_intent_revision = state.progress_revision;
      triggers.push(...completion(state, 'finish_intent'));
    } else if (event.type === 'todo_state') {
      updateTodo(state, event.todo_progress ?? triggerEvent(event).todo_progress);
    } else if (event.type === 'task_updated') {
      for (const task of taskList(event)) {
        if (text(task.task_id)) applyTask(state, task, triggers);
      }
    } else if (event.type === 'turn_end') {
      state.idle_turns = (state.turn_revision ?? 0) === state.positive_progress_revision ? state.idle_turns + 1 : 0;
      state.turn_revision = state.positive_progress_revision;
      observeStall(state, null, triggers);
    } else if (event.type === 'loop_guard_notice' || event.type === 'loop-guard:notice') {
      state.guard_notice = true;
      observeStall(state, null, triggers);
    } else if (event.type === 'tool_call') {
      registerCall(state, event, context);
    } else if (event.type === 'tool_result') {
      if (!Object.hasOwn(state.calls, event.toolCallId) && event.tool_call) {
        registerCall(state, event.tool_call, context);
      }
      const call = Object.hasOwn(state.calls, event.toolCallId) ? state.calls[event.toolCallId] : null;
      if (call && !call.completed && !call.invalidated && !call.oracle_descendant) {
        call.completed = true;
        const outcome = classifyOutcome(event);
        if (call.eligible && !call.delegated) {
          advance(state);
          if (outcome.outcome === 'success') positive(state);
          const predecessor = call.predecessor;
          const normalized = outcome.outcome === 'failure' ? event.normalized_failure_key ?? failureKey(event) : null;
          const changed = predecessor?.edit_revision < state.edit_revision &&
            predecessor.normalized_failure_key !== normalized;
          const same = outcome.outcome === 'failure' && predecessor?.key === call.key &&
            predecessor.error_class === outcome.error_class && !changed;
          const summary = {
            tool_call_id: call.tool_call_id, key: call.key, ...outcome,
            count: same ? predecessor.count + 1 : outcome.outcome === 'failure' ? 1 : 0,
            emitted: same ? predecessor.emitted : false,
            ...(outcome.outcome === 'failure' ? {
              edit_revision: state.edit_revision, normalized_failure_key: normalized,
              error_excerpts: [...(same ? predecessor.error_excerpts ?? [] : []), errorExcerpt(event)].slice(-2),
            } : {}),
          };
          if (same && summary.count === 2 && !summary.emitted) {
            summary.emitted = true;
            triggers.push({
              kind: 'repeated_failure', operation_key: call.key,
              error_class: outcome.error_class, count: 2,
              tool_call_ids: [predecessor.tool_call_id, call.tool_call_id],
              progress_revision: state.progress_revision,
            });
          }
          // Late completion of older/background work cannot replace the latest
          // admitted operation or erase its already-established retry chain.
          if (state.predecessor?.tool_call_id === call.tool_call_id) state.predecessor = summary;
        } else if (editTools.has(call.tool_name) && outcome.outcome === 'success') {
          advance(state);
          state.edit_revision++;
          positive(state);
        } else if (outcome.outcome === 'failure' && ['task', 'eval'].includes(call.tool_name)) {
          const [fact] = taskList(event);
          if (call.tool_name === 'task' && fact?.task_id) {
            applyTask(state, { ...call.task_inputs?.[0], ...fact, status: 'failed' }, triggers);
          } else observeStall(state, call.tool_call_id, triggers);
        } else if (taskTools.has(call.tool_name) && outcome.outcome === 'success') {
          const facts = taskList(event);
          for (const [index, fact] of facts.entries()) {
            applyTask(state, { ...call.task_inputs?.[index], ...fact, tool_call_id: call.tool_call_id,
              spawn: call.tool_name === 'task', send: call.tool_name === 'task_send' }, triggers);
          }
        } else if (outcome.outcome === 'success') {
          switch (call.tool_name) {
            case 'todo':
              updateTodo(state, event.todo_progress ?? todoProgress(event.details?.phases));
              break;
            case 'brief':
              if (terminalBrief.has(call.brief_status)) triggers.push(...completion(state, 'brief'));
              break;
            case 'update_goal':
              if (event.goal_complete || event.details?.goal?.status === 'complete') {
                triggers.push(...completion(state, 'update_goal'));
              }
              break;
          }
        }
      }
    }
  }
  const selected = selectFailureTrigger(triggers);
  if (selected) return { state, triggers: [{ ...selected, progress_revision: state.progress_revision }] };
  return { state, triggers };
}
