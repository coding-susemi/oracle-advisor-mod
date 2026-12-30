import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { CONSULT_CAP, WORK_CONSULTS, NUDGE_CAP, FAILURE_NUDGES, RECEIPT_FIELDS } from './contracts.mjs';
import {
  applyTriggerEvent, classifyOutcome, createTriggerState, editTools, eligible,
  parseVerifierEnvelope, taskTools, triggerDelta,
} from './triggers.mjs';

const agentDirectory = () => process.env.SENPI_CODING_AGENT_DIR ?? process.env.OMO_CODING_AGENT_DIR;
const rule = 'Consult the oracle with oracle_consult when stuck. ' +
  'Call oracle_advisor with action "finish_intent" ONLY once before final handoff after all todos/workers complete. ' +
  'For a REDIRECT, record followed or declined through oracle_record_stop using its redirect_id.';
const completionNotice = 'Oracle advisor: before final handoff, call oracle_consult with kind "completion" ' +
  'to review the current progress revision.';
const passive = new Set(['read', 'grep', 'ls', 'oracle_advisor']);
const terminalBrief = new Set(['done', 'completed', 'finished', 'ready_for_handoff']);
const FAILURE_TRIGGER_KINDS = new Set(['repeated_failure', 'task_retry_loop', 'verifier_reject_streak', 'orchestrator_stall']);
const channel = 'senpi:extension-rpc-event';
const PENDING_CALL_LIMIT = 512;
const trackedTool = name => eligible(name) || editTools.has(name) || taskTools.has(name) ||
  name === 'brief' || name === 'update_goal' || name === 'oracle_consult' || name === 'eval';
const lastFailure = (job, state) =>
  job.nudges.findLast(n => n.kind === 'failure')?.tool_turn ?? state.nudger_last_failure_turn;

function deliveryKey(event, record) {
  if (event.type === 'task_updated') {
    const id = record.tool_call_ids.at(-1);
    const task = event.task_facts.find(fact => JSON.stringify([fact.task_id, fact.run_epoch ?? 0]) === id &&
      (record.source !== 'verifier_reject_streak' || fact.envelope));
    return task && JSON.stringify([id, task.envelope ?? task.status]);
  }
  return JSON.stringify([event.type, event.toolCallId, event.outcome, event.error_class]);
}
const toolResult = (status, text = '') => ({
  content: text ? [{ type: 'text', text }] : [],
  details: { status }, structuredContent: { status },
});

function verifierUpdate(event) {
  const task = event.details?.snapshot ?? event.details ?? event.structuredContent;
  const raw = task?.final_response ?? task?.result ?? event.structuredContent ?? task;
  const part = Array.isArray(event.content) && event.content.length === 1 ? event.content[0] : null;
  const envelope = parseVerifierEnvelope(raw) ?? (part && typeof part === 'object' && typeof part.text === 'string'
    ? parseVerifierEnvelope(part.text) : null);
  if (!envelope) return;
  const final_response = { [envelope.kind]: { verdict: envelope.verdict } };
  return { type: 'task_updated', task: { ...task, task_id: task?.task_id ?? event.input?.task_id, final_response } };
}

export function registerNudger(pi, runtime, { agentDir = agentDirectory } = {}) {
  const { ledger } = runtime;
  let detector, detectorRevision, sessionId;
  let ephemeralJobKey = null;
  let ephemeralIdleTurns = 0;
  let ephemeralTurnRev = -1;
  let turnHasTools = false;
  const pendingCalls = new Map();
  const clearEphemeral = () => {
    pendingCalls.clear();
    ephemeralIdleTurns = 0;
    ephemeralTurnRev = -1;
    turnHasTools = false;
  };
  const syncEphemeral = job => {
    const key = job ? `${job.job_id}:${job.job_epoch}` : null;
    if (key !== ephemeralJobKey || (detectorRevision !== undefined && detectorRevision !== ledger.triggerRevision)) {
      ephemeralJobKey = key;
      clearEphemeral();
    }
  };
  const isOracleDescendant = (state, callId, parentId) => {
    const seen = new Set();
    let cur = parentId ?? null;
    if (callId && pendingCalls.get(callId)?.oracle_descendant) return true;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const persisted = Object.hasOwn(state.calls, cur) ? state.calls[cur] : null;
      if (persisted) {
        if (persisted.tool_name === 'oracle_consult' || persisted.oracle_descendant === true) return true;
        cur = persisted.parent_tool_call_id ?? null;
        continue;
      }
      const buffered = pendingCalls.get(cur);
      if (buffered) {
        if (buffered.toolName === 'oracle_consult' || buffered.oracle_descendant === true) return true;
        cur = buffered.parentToolCallId ?? null;
        continue;
      }
      break;
    }
    return false;
  };
  const shouldPersistBuffered = (buffered, event, state, job) => {
    const outcome = classifyOutcome(event);
    const name = buffered.toolName;
    if (eligible(name)) {
      return outcome.outcome === 'failure' || state.predecessor?.outcome === 'failure' ||
        job.pending_nudge?.call_id === event.toolCallId;
    }
    if (editTools.has(name)) return outcome.outcome === 'success';
    if (name === 'eval') return outcome.outcome === 'failure';
    if (taskTools.has(name)) return outcome.outcome === 'success' || (name === 'task' && outcome.outcome === 'failure');
    if (name === 'brief') return outcome.outcome === 'success';
    if (name === 'update_goal') return outcome.outcome === 'success' && event.details?.goal?.status === 'complete';
    return false;
  };
  const activeJob = () => {
    if (runtime.getSessionStatus() !== 'lead') return null;
    const job = ledger.jobFacts;
    return job?.status === 'active' ? job : null;
  };
  const append = (type, data, job) => {
    try {
      return ledger.append({
        type, job_id: job.job_id, job_epoch: job.job_epoch, ...data,
      }, { snapshot: false });
    } catch (error) {
      detector = undefined;
      throw error;
    }
  };
  const stateFor = job => {
    if (!detector || detectorRevision !== ledger.triggerRevision) {
      detector = createTriggerState({ active: true, snapshot: ledger.triggerState });
      detectorRevision = ledger.triggerRevision;
    }
    detector.active = true;
    detector.progress_revision = job.progress_revision;
    return detector;
  };
  function persist(state, job, delta) {
    const { calls: _calls, ...summary } = state;
    const boundary = delta.event.type === 'checkpoint';
    if (!boundary && !delta.event.toolCallId && isDeepStrictEqual(summary, job.trigger_state)) return;
    const count = (state.nudger_since_checkpoint ?? 0) + 1;
    const checkpoint = boundary || count === 32;
    state.nudger_since_checkpoint = checkpoint ? 0 : count;
    state.nudger_epoch = job.job_epoch;
    const { progress_revision, positive_progress_revision, edit_revision, completion_covered_revision,
      finish_intent_revision, completion_stage, pending_verifier_fix, todo_progress, human_review_count } = state;
    append('trigger_state_recorded', {
      ...delta, nudger: triggerDelta(null, {}, state).nudger,
      ...(checkpoint ? { checkpoint: { progress_revision, positive_progress_revision, edit_revision,
        completion_covered_revision, finish_intent_revision, completion_stage,
        pending_verifier_fix, todo_progress, human_review_count } } : {}),
    }, job);
    detectorRevision = ledger.triggerRevision;
  }
  function checkpoint(event) {
    const job = activeJob();
    if (!job) return;
    const state = stateFor(job);
    if (state.nudger_epoch !== job.job_epoch || (event?.type !== 'seed_bound' && state.nudger_since_checkpoint)) {
      persist(state, job, triggerDelta({ type: 'checkpoint' }));
    }
  }
  function plannedNotice(trigger, state, job) {
    const kind = FAILURE_TRIGGER_KINDS.has(trigger.kind) ? 'failure' : 'completion';
    const pending = runtime.transport.running || ledger.hasPendingConsult;
    if (pending || job.counters.consults >= CONSULT_CAP || job.counters.nudges >= NUDGE_CAP) return;
    if (kind === 'failure' && (job.counters.failure_nudges >= FAILURE_NUDGES ||
        job.counters.work >= WORK_CONSULTS)) return;
    if (kind === 'completion' && job.nudges.some(nudge => nudge.kind === 'completion')) return;
    const episode = kind === 'failure' ? JSON.stringify(trigger.tool_call_ids) : 'completion';
    if (job.nudges.some(nudge => nudge.episode_id === episode)) return;
    const turn = state.nudger_tool_turn ?? 0;
    const last = lastFailure(job, state);
    if (kind === 'failure' && last !== undefined && turn - last < 2) return;
    return {
      kind, episode_id: episode, progress_revision: state.progress_revision,
      tool_turn: turn, source: trigger.source ?? 'repeated_failure',
      ...(kind === 'failure' ? {
        tool_call_ids: trigger.tool_call_ids, error_class: trigger.error_class,
        operation_key: trigger.operation_key,
        failure_digest: createHash('sha256').update(trigger.operation_key).digest('hex'),
      } : {}),
    };
  }
  function deliver(record, job) {
    append('nudge_recorded', record, job);
    const directory = agentDir();
    if (directory) {
      const { operation_key: _operationKey, ...accounting } = record;
      try {
        mkdirSync(join(directory, 'logs'), { recursive: true });
        appendFileSync(join(directory, 'logs/oracle-advisor.jsonl'), JSON.stringify({
          ...Object.fromEntries(RECEIPT_FIELDS.map(field => [field, null])),
          at: new Date().toISOString(), event: 'nudge', status: 'nudged',
          job_id: job.job_id, job_epoch: job.job_epoch,
          calls_remaining: CONSULT_CAP - job.counters.consults, ...accounting,
        }) + '\n');
      } catch { /* Optional accounting I/O must not fail the main's tool. */ }
    }
    return record.kind === 'failure'
      ? `Oracle advisor: repeated ${record.error_class} in calls ${record.tool_call_ids.join(' and ')}. ` +
        'Call oracle_consult with kind "work" before repeating this operation.'
      : completionNotice;
  }
  function observe(job, event, context) {
    const state = stateFor(job);
    const delta = triggerDelta(event, context);
    if (delta.event.task_facts) {
      delta.event.task_facts = delta.event.task_facts.filter(task => !ledger.ownsTask(task.task_id));
      if (event.type === 'task_updated' && !delta.event.task_facts.length) return;
    }
    const redelivery = event.type === 'tool_result' && job.pending_nudge?.call_id === event.toolCallId;
    const { triggers } = applyTriggerEvent(state, delta.event);
    if (event.type === 'disposition_accepted') state.nudger_disposition_count = job.dispositions.length;
    if (event.type === 'tool_result' && !redelivery) {
      state.nudger_turn_has_tools = true;
      turnHasTools = true;
    }
    const record = triggers.length && plannedNotice(triggers[0], state, job);
    // Only a budget-approved notice is recoverable. Its acknowledgement is
    // the ordinary nudge_recorded row; a reload alone never sends anything.
    if (record) delta.pending_nudge = { ...record, delivery_key: deliveryKey(delta.event, record),
      ...(event.toolCallId ? { call_id: event.toolCallId } : {}) };
    if (!redelivery) persist(state, job, delta);
    if (record) return deliver(record, job);
    const pending = job.pending_nudge;
    if (!pending?.delivery_key || pending.progress_revision !== state.progress_revision ||
        pending.delivery_key !== deliveryKey(delta.event, pending)) return;
    if (pending.kind === 'completion' && !triggers.length) return;
    const retry = plannedNotice({ ...pending, kind: pending.source }, state, job);
    if (retry) return deliver(retry, job);
  }
  ledger.subscribe(data => {
    if (data.type === 'job_opened' || data.type === 'seed_bound') return checkpoint(data);
    if (!['consult_finished', 'stop_disposition'].includes(data.type)) return;
    const job = activeJob();
    if (!job) return;
    if (data.type === 'consult_finished' && data.kind === 'completion' &&
        data.status === 'answered' && data.verdict) {
      observe(job, { type: 'completion_covered', progress_revision: data.progress_revision });
    } else if (data.type === 'stop_disposition') {
      const state = stateFor(job);
      if (job.dispositions.length > (state.nudger_disposition_count ?? 0)) {
        observe(job, { type: 'disposition_accepted' });
      }
    }
  });
  pi.on('agent_end', checkpoint);
  pi.on('session_compact', checkpoint);
  pi.on('before_agent_start', event => {
    if (activeJob()) return { systemPrompt: `${event.systemPrompt}\n\n${rule}` };
  });
  pi.on('session_start', (_event, ctx) => { sessionId = ctx.sessionManager.getSessionId?.(); clearEphemeral(); ephemeralJobKey = null; });
  function background(event, job = activeJob()) {
    if (!job) return;
    const content = observe(job, event);
    if (content) pi.sendMessage({ customType: 'oracle-advisor-nudge', content, display: true }, { triggerTurn: false });
  }
  const updated = event => {
    if (event?.name !== 'omo.task.updated') return;
    const parent = event.data?.parent_session_id;
    if (parent && sessionId && parent !== sessionId) return;
    background({ type: 'task_updated', data: event.data });
  };
  const unsubscribe = pi.events?.on?.(channel, updated);
  pi.on('session_shutdown', () => {
    clearEphemeral();
    ephemeralJobKey = null;
    if (typeof unsubscribe === 'function') unsubscribe();
    else pi.events?.off?.(channel, updated);
  });
  pi.on('task_updated', event => background({ ...event, type: 'task_updated' }));
  pi.on('message_end', ({ message }) => {
    if (message?.customType === 'loop-guard:notice') {
      const job = activeJob();
      if (!job) return;
      syncEphemeral(job);
      const state = stateFor(job);
      const posRev = state.positive_progress_revision ?? 0;
      if (ephemeralTurnRev === posRev && ephemeralIdleTurns > state.idle_turns) {
        while (state.idle_turns < ephemeralIdleTurns && state.idle_turns < 2) {
          background({ type: 'turn_end' }, job);
        }
      }
      return background({ type: 'loop_guard_notice' }, job);
    }
    if (message?.customType !== 'omo-senpi:wake') return;
    const producers = message.details?.producerDetails ?? message.details;
    if (!Array.isArray(producers)) return;
    const tasks = producers
      .flatMap(item => Array.isArray(item?.details) ? item.details : [item?.details ?? item])
      .map(item => item?.snapshot ?? item);
    background({ type: 'task_updated', tasks });
  });
  pi.on('tool_call', (event, ctx) => {
    if (passive.has(event.toolName) || ['todo', 'task_output'].includes(event.toolName) || (event.toolName === 'brief' &&
        !terminalBrief.has(triggerDelta(event).event.brief_status))) return;
    const job = activeJob();
    if (!job || typeof event.toolCallId !== 'string' || !event.toolCallId.trim()) return;
    syncEphemeral(job);
    const state = stateFor(job);
    if (Object.hasOwn(state.calls, event.toolCallId) || pendingCalls.has(event.toolCallId)) return;
    if (!trackedTool(event.toolName)) return;
    // Persist oracle_consult immediately so descendants stay excluded across reloads.
    if (event.toolName === 'oracle_consult') {
      observe(job, event, { cwd: ctx.cwd });
      return;
    }
    const descendant = isOracleDescendant(state, event.toolCallId, event.parentToolCallId);
    if (pendingCalls.size >= PENDING_CALL_LIMIT) pendingCalls.delete(pendingCalls.keys().next().value);
    pendingCalls.set(event.toolCallId, {
      type: 'tool_call',
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      parentToolCallId: event.parentToolCallId ?? null,
      oracle_descendant: descendant,
      input: event.input,
      cwd: ctx.cwd,
    });
  });
  pi.on('tool_result', (event, ctx) => {
    if (passive.has(event.toolName)) return;
    const job = activeJob();
    if (!job) return;
    syncEphemeral(job);
    const state = stateFor(job);
    const call = state.calls[event.toolCallId];
    const buffered = pendingCalls.get(event.toolCallId);
    if (call?.oracle_descendant || call?.invalidated ||
        (call?.completed && job.pending_nudge?.call_id !== event.toolCallId)) {
      pendingCalls.delete(event.toolCallId);
      return;
    }
    let signal = event;
    if (!call && buffered) {
      if (buffered.oracle_descendant || isOracleDescendant(state, event.toolCallId, buffered.parentToolCallId)) {
        pendingCalls.delete(event.toolCallId);
        return;
      }
      if (!shouldPersistBuffered(buffered, event, state, job)) {
        pendingCalls.delete(event.toolCallId);
        return;
      }
      signal = {
        ...event,
        parentToolCallId: event.parentToolCallId ?? buffered.parentToolCallId ?? null,
        tool_call: buffered,
      };
    } else if (!call) {
      if (isOracleDescendant(state, event.toolCallId, event.parentToolCallId)) return;
      if (classifyOutcome(event).outcome !== 'success') return;
      if (event.toolName === 'todo') signal = { type: 'todo_state', phases: event.details?.phases };
      else if (event.toolName === 'task_output') signal = verifierUpdate(event);
      else return;
      if (!signal) return;
    }
    pendingCalls.delete(event.toolCallId);
    let text;
    try {
      text = observe(job, signal, { cwd: ctx.cwd });
    } catch (error) {
      if (buffered) pendingCalls.set(event.toolCallId, buffered);
      throw error;
    }
    if (text) return {
      content: [...(event.content ?? []), { type: 'text', text }],
      structuredContent: event.structuredContent, details: event.details,
    };
  });
  pi.on('turn_end', event => {
    const job = activeJob();
    if (!job) return;
    syncEphemeral(job);
    const state = stateFor(job);
    const turn = state.nudger_tool_turn ?? 0;
    const last = lastFailure(job, state);
    const cooling = last !== undefined && turn - last < 2;
    const hasTools = turnHasTools || state.nudger_turn_has_tools || (cooling && event.toolResults?.length);
    turnHasTools = false;
    if (cooling && hasTools) {
      state.nudger_tool_turn = turn + 1;
      state.nudger_turn_has_tools = false;
      background({ type: 'turn_end' }, job);
      return;
    }
    if (state.guard_notice && !state.stall_reported) {
      background({ type: 'turn_end' }, job);
      return;
    }
    const posRev = state.positive_progress_revision ?? 0;
    ephemeralIdleTurns = ephemeralTurnRev === posRev ? Math.min(2, ephemeralIdleTurns + 1) : 0;
    ephemeralTurnRev = posRev;
  });
  runtime.registerTool({
    name: 'oracle_advisor', label: 'Oracle completion intent',
    description: 'Declare final handoff intent and check whether current progress has completion advice.',
    parameters: {
      type: 'object', properties: { action: { type: 'string', enum: ['finish_intent'] } },
      required: ['action'], additionalProperties: false,
    },
    async execute(_id, args) {
      if (args?.action !== 'finish_intent' || Object.keys(args).length !== 1) {
        return toolResult('invalid_arguments');
      }
      const job = activeJob();
      if (!job) return toolResult('no_nudge');
      const state = stateFor(job);
      if (state.pending_verifier_fix) return toolResult('not_ready');
      if (state.active_background_tasks.length || state.todo_progress.open) {
        const { total, open, completed, final_wave_open } = state.todo_progress;
        const milestone = (total && completed / total >= 0.8) || (open && open === final_wave_open);
        return toolResult(milestone ? 'milestone_armed' : 'not_ready');
      }
      if (state.completion_covered_revision === state.progress_revision) return toolResult('already_checked');
      const text = observe(job, { type: 'finish_intent' });
      if (text) return toolResult('nudge', text);
      if (runtime.transport.running || ledger.hasPendingConsult) return toolResult('backoff');
      const exhausted = job.counters.consults >= CONSULT_CAP || job.counters.nudges >= NUDGE_CAP;
      return toolResult(exhausted && !job.nudges.some(n => n.kind === 'completion') ? 'no_budget' : 'no_nudge');
    },
  });
}
