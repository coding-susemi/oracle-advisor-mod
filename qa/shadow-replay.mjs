#!/usr/bin/env node
// Standalone read-only offline shadow replay for Gen8 Oracle Advisor KPIs.
// Uses Node built-ins + local product ESM modules only; NEVER imported by src/extension.mjs.
// Zero provider calls, zero live session/config writes, zero transcript/secret dumps.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

import { CONSULT_CAP, WORK_CONSULTS } from '../src/contracts.mjs';
import { createLedger, replayLedger } from '../src/ledger.mjs';
import { getNature, registerNature } from '../src/nature.mjs';
import { registerNudger } from '../src/nudger.mjs';
import { registerConsultTool } from '../src/consult.mjs';
import {
  driverFamilyOf,
  loadDefaultRouting,
  loadTaskNature,
  readDriver,
  resolveAdvisor,
  validateRouting,
} from '../src/seams.mjs';
import { readBranch } from '../src/session-branch.mjs';
import { applyTriggerEvent, createTriggerState } from '../src/triggers.mjs';
import { runtimeFiles } from '../scripts/build.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_AGENT_DIR = process.env.SENPI_CODING_AGENT_DIR ?? process.env.OMO_CODING_AGENT_DIR ?? '';
const defaultSessionPath = (projectDir, fileName) =>
  DEFAULT_AGENT_DIR ? join(DEFAULT_AGENT_DIR, 'sessions', projectDir, fileName) : '';

export const DEFAULT_INPUTS = Object.freeze({
  t1gj: Object.freeze({
    path: defaultSessionPath(
      '--C--Users-USER-orca-projects-piomo-self-improvement-loop--',
      '2026-12-30T02-14-10-623Z_01a2c4b9-f3bf-736f-bfc1-44f8272c4a6f.jsonl',
    ),
    sha256: 'c774255c0afbff7a25ec7fd83fdf7ff45e71535b491235d6bbdc85e14565386f',
    baseline_trigger_state_recorded: 1860,
    max_total_oracle_rows: 255,
  }),
  t1g2: Object.freeze({
    path: defaultSessionPath(
      '--C--Users-USER-orca-projects-piomo-briefing--',
      '2026-12-30T00-09-56-551Z_01a2c448-3647-7d6b-af1b-33f766cf5222.jsonl',
    ),
    sha256: '9b0541c7e81152cc46c70cd7c571e91c2d6b380f1be595056fb94b5ba191a9e2',
    baseline_trigger_state_recorded: 1419,
    max_total_oracle_rows: 245,
  }),
});

export const RETIRED_PROVIDER_RE = /(?:anthropic-subscription|antigravity-ocx|ollama|gpt-6-astra)/i;
export const LIVE_GPT_SHARE_HOLD_NOTE =
  'HOLD (post-cutover owner-approval gated; see docs/gen8-rollout-runbook.md)';

const RPC_CHANNEL = 'senpi:extension-rpc-event';
const PASSIVE_WAKE_TYPES = new Set(['omo-senpi:wake', 'loop-guard:notice']);

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function isGptProfile(table, profile) {
  if (!profile || !table?.profiles?.[profile]) return false;
  return table.profiles[profile].family === 'gpt';
}

function createReplayHost({ sessionId, cwd, model = null }) {
  const handlers = new Map();
  const rpcHandlers = new Map();
  const tools = new Map();
  const entries = [];
  const sentMessages = [];

  const pi = {
    sessionKind: 'interactive',
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    },
    events: {
      on(channel, fn) {
        if (!rpcHandlers.has(channel)) rpcHandlers.set(channel, []);
        rpcHandlers.get(channel).push(fn);
        return () => {
          const list = rpcHandlers.get(channel);
          if (!list) return;
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
      off(channel, fn) {
        const list = rpcHandlers.get(channel);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    appendEntry(customType, data) {
      entries.push({
        type: 'custom',
        id: `entry-${entries.length + 1}`,
        customType,
        data: structuredClone(data),
      });
    },
    sendMessage(message, opts) {
      sentMessages.push({
        customType: message?.customType ?? null,
        triggerTurn: opts?.triggerTurn ?? null,
        deliverAs: opts?.deliverAs ?? null,
      });
    },
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
  };

  const ctx = {
    cwd,
    model,
    hasUI: false,
    ui: { notify() {} },
    sessionManager: {
      getBranch: () => entries,
      getFullBranch: () => entries,
      getEntries: () => entries,
      getLeafId: () => entries.at(-1)?.id ?? null,
      getSessionFile: () => `shadow-replay/${sessionId}.jsonl`,
      getSessionId: () => sessionId,
    },
  };

  async function emit(name, event = {}) {
    const results = [];
    for (const fn of handlers.get(name) ?? []) {
      results.push(await fn(event, ctx));
    }
    return results;
  }

  function emitRpc(channel, event) {
    for (const fn of rpcHandlers.get(channel) ?? []) {
      fn(event);
    }
  }

  return { pi, ctx, tools, entries, sentMessages, emit, emitRpc };
}

function unwrapWakeTasks(rawDetails) {
  const producers = Array.isArray(rawDetails?.producerDetails)
    ? rawDetails.producerDetails
    : Array.isArray(rawDetails)
      ? rawDetails
      : [];
  const out = [];
  for (const item of producers) {
    const inner = item?.details ?? item;
    if (Array.isArray(inner)) {
      for (const task of inner) {
        if (task && typeof task === 'object') out.push(task.snapshot ?? task);
      }
    } else if (inner && typeof inner === 'object') {
      out.push(inner.snapshot ?? inner);
    }
  }
  return out;
}

function extractTodoLabel(input) {
  const fields = [input?.task_summary, input?.description, input?.name];
  for (const value of fields) {
    if (typeof value !== 'string') continue;
    const match = /\bTodo\s+(\d+[a-z]?)\b/i.exec(value);
    if (match) return `todo:${match[1].toLowerCase()}`;
  }
  return null;
}

function verifyInputSha256(name, filePath, expectedSha) {
  if (!existsSync(filePath)) {
    return {
      name,
      path: filePath,
      expected_sha256: expectedSha,
      actual_sha256: null,
      match: false,
      error: 'input_file_missing',
    };
  }
  const rawBytes = readFileSync(filePath);
  const actualSha = sha256Hex(rawBytes);
  const match = actualSha === String(expectedSha).toLowerCase();
  return {
    name,
    path: filePath,
    bytes: rawBytes.length,
    expected_sha256: String(expectedSha).toLowerCase(),
    actual_sha256: actualSha,
    match,
    error: match ? null : 'sha256_mismatch',
    rawBytes: match ? rawBytes : null,
  };
}

async function replaySingleTrace(name, rawBytes, routingTable, {
  skipEarlyCloseoutSignals = false,
  rawWakeWithoutRpc = false,
  injectMutatedEarlyBrief = false,
} = {}) {
  const rawLines = rawBytes
    .toString('utf8')
    .split(/\r?\n/)
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line));

  const header = rawLines[0] ?? {};
  const sessionId = `${name}-${header.id ?? 'session'}-${skipEarlyCloseoutSignals ? 'brief' : rawWakeWithoutRpc ? 'rawwake' : 'main'}`;
  const cwd = typeof header.cwd === 'string' ? header.cwd : '';

  const host = createReplayHost({ sessionId, cwd });
  const ledger = createLedger(host.pi);
  const runtime = {
    generation: 1,
    ledger,
    getSessionStatus: () => 'lead',
    transport: { running: false },
    registerTool: def => host.pi.registerTool(def),
  };
  const nature = registerNature(host.pi, runtime);
  registerNudger(host.pi, runtime, { agentDir: () => null });
  await host.emit('session_start', {});

  // Parallel pure detector state to observe ALL candidate triggers (unbounded by FAILURE_NUDGES=2 cap)
  const candidateState = createTriggerState({ active: false });

  let currentLine = 0;
  let jobOpened = false;
  let currentModel = '';
  let driver = null;
  let nonOracleRows = 0;
  let baselineTriggerStateRecorded = 0;
  let baselineOracleAdvisorRows = 0;
  let turnToolResults = [];

  const callArgsById = new Map();
  const taskEpochById = new Map();
  const taskMetaById = new Map();
  const seenWakeTickets = new Set();
  const seenCustodyTickets = new Set();
  const pendingCustodyByTicket = new Map();

  const normalizationStats = {
    tool_calls: 0,
    tool_results: 0,
    eval_nested_calls: 0,
    todo_tool_results: 0,
    senpi_todo_state_entries: 0,
    wake_custom_messages: 0,
    work_custody_messages: 0,
    loop_guard_notices: 0,
    turn_ends: 0,
    anchored_todo_matches: 0,
    unanchored_todo_matches: 0,
  };

  const nudgesDelivered = [];
  const candidateTriggers = [];
  const finishIntentCalls = [];
  const briefCalls = [];
  const todoActivity = new Map(); // todo:N -> { spawns, revivals, rejects, confirmed }
  let mutatedEarlyBriefInjected = false;

  let postEditProbe = {
    first_failure_line: null,
    edits_between_lines: [],
    edit_revision_before_edits: null,
    edit_revision_after_edits: null,
    second_failure_line: null,
    second_failure_triggers: null,
    predecessor_count_after_second: null,
    forgiven: false,
  };

  function ensureTodoActivity(todoId) {
    if (!todoId) return null;
    if (!todoActivity.has(todoId)) {
      todoActivity.set(todoId, { spawns: 0, revivals: 0, rejects: 0, confirmed: 0, tasks: [] });
    }
    return todoActivity.get(todoId);
  }

  ledger.subscribe(ev => {
    if (ev.type === 'nudge_recorded') {
      nudgesDelivered.push({
        line: currentLine,
        kind: ev.kind,
        source: ev.source,
        error_class: ev.error_class ?? null,
        progress_revision: ev.progress_revision,
        todo_open: ledger.state.job?.trigger_state?.todo_progress?.open ?? null,
        active_bg: ledger.state.job?.trigger_state?.active_background_tasks?.length ?? null,
      });
    }
  });

  function observeCandidate(ev, label) {
    const { triggers } = applyTriggerEvent(candidateState, ev, { cwd });
    for (const trig of triggers) {
      const kind = trig.kind === 'completion' ? 'completion' : 'work';
      const nat = getNature(sessionId, kind);
      const resolved = resolveAdvisor({
        kind,
        mainModel: currentModel || undefined,
        driver,
        nature: nat,
        table: routingTable,
      });
      const involvedTaskIds = [];
      const involvedTodos = new Set();
      for (const rawId of trig.tool_call_ids ?? []) {
        let tid = rawId;
        try {
          const parsed = JSON.parse(rawId);
          if (Array.isArray(parsed) && typeof parsed[0] === 'string') tid = parsed[0];
        } catch { /* raw call id */ }
        const meta = taskMetaById.get(tid);
        if (meta) {
          involvedTaskIds.push(meta.task_id ?? tid);
          if (meta.todo) involvedTodos.add(meta.todo);
        } else {
          involvedTaskIds.push(tid);
        }
      }
      // Determine owning task/todo of the event that fired this trigger
      let ownerTodo = null;
      if (trig.kind === 'verifier_reject_streak' || trig.kind === 'task_retry_loop') {
        const lastId = involvedTaskIds.at(-1);
        ownerTodo = taskMetaById.get(lastId)?.todo ?? null;
      }
      candidateTriggers.push({
        line: currentLine,
        label,
        kind: trig.kind,
        source: trig.source ?? trig.kind,
        error_class: trig.error_class ?? null,
        todo_open: candidateState.todo_progress.open,
        active_bg: candidateState.active_background_tasks.length,
        owner_todo: ownerTodo,
        involved_todos: [...involvedTodos],
        involved_task_ids: involvedTaskIds,
        nature: nat,
        driver,
        main_family: driverFamilyOf(currentModel),
        advisor_profile: resolved.profile,
        advisor_source: resolved.source,
        advisor_reason: resolved.reason,
        advisor_is_gpt: isGptProfile(routingTable, resolved.profile),
      });
    }
    return triggers;
  }

  async function deliverWake(tasks) {
    if (!tasks.length) return;
    const enriched = tasks.map(t => {
      if (!rawWakeWithoutRpc && t.task_id && t.run_epoch === undefined && taskEpochById.has(t.task_id)) {
        return { ...t, run_epoch: taskEpochById.get(t.task_id) };
      }
      return t;
    });
    // Record ground-truth verifier verdict stats per Todo
    for (const t of enriched) {
      const meta = taskMetaById.get(t.task_id);
      if (meta?.todo && typeof t.final_response === 'string') {
        const m = /"verdict"\s*:\s*"([^"]+)"/.exec(t.final_response);
        if (m) {
          const act = ensureTodoActivity(meta.todo);
          if (['needs-fix', 'needs_fix', 'reject', 'rejected', 'REJECT'].includes(m[1])) act.rejects++;
          else if (['confirmed', 'APPROVE'].includes(m[1])) act.confirmed++;
        }
      }
    }
    if (!rawWakeWithoutRpc) {
      // Live host emits omo.task.updated RPC event (with run_epoch) + wake message_end.
      host.emitRpc(RPC_CHANNEL, {
        name: 'omo.task.updated',
        data: { parent_session_id: sessionId, tasks: enriched },
      });
      await host.emit('message_end', {
        message: { customType: 'omo-senpi:wake', details: { producerDetails: enriched } },
      });
      observeCandidate({ type: 'task_updated', tasks: enriched }, 'wake');
    } else {
      // Raw probe: deliver unflattened wake without RPC or epoch tracking to measure raw nudger behavior.
      await host.emit('message_end', {
        message: { customType: 'omo-senpi:wake', details: { producerDetails: tasks } },
      });
    }
  }

  for (let i = 0; i < rawLines.length; i++) {
    currentLine = i + 1;
    const r = rawLines[i];

    if (r.type === 'model_change') {
      currentModel = `${r.provider ?? ''}/${r.modelId ?? ''}`;
      host.ctx.model = { provider: r.provider ?? '', id: r.modelId ?? '' };
      nonOracleRows++;
      continue;
    }

    if (r.type === 'custom' && r.customType === 'oracle-advisor') {
      baselineOracleAdvisorRows++;
      if (r.data?.type === 'trigger_state_recorded') baselineTriggerStateRecorded++;
      if (!jobOpened && r.data?.type === 'job_opened') {
        jobOpened = true;
        ledger.append({ type: 'job_opened', job_id: 'J1', job_epoch: 1, at: r.data.at ?? r.timestamp });
        nature.noteJobOpen(sessionId);
        observeCandidate({ type: 'job_started' }, 'job_started');
      }
      continue;
    }

    nonOracleRows++;

    if (r.type === 'custom' && r.customType === 'primary-agent/v1') {
      host.entries.push({ type: 'custom', id: r.id ?? `pa-${currentLine}`, customType: 'primary-agent/v1', data: r.data });
      const parsed = readDriver([r]);
      if (parsed) driver = parsed.agentId;
      continue;
    }

    if (r.type === 'custom' && r.customType === 'senpi.todo-state') {
      normalizationStats.senpi_todo_state_entries++;
      host.entries.push({ type: 'custom', id: r.id ?? `todo-${currentLine}`, customType: 'senpi.todo-state', data: r.data });
      observeCandidate({ type: 'todo_state', data: r.data }, 'senpi.todo-state');
      continue;
    }

    if (r.type === 'custom' && r.customType === 'work-custody') {
      const msg = r.data?.payload?.message;
      if (msg && PASSIVE_WAKE_TYPES.has(msg.customType)) {
        normalizationStats.work_custody_messages++;
        const ticketId = r.data?.ticketId ?? msg.details?.ticketId ?? `wc-${currentLine}`;
        seenCustodyTickets.add(ticketId);
        pendingCustodyByTicket.set(ticketId, { customType: msg.customType, details: msg.details });
      }
      continue;
    }

    if (r.type === 'custom_message' && PASSIVE_WAKE_TYPES.has(r.customType)) {
      const ticketId = r.details?.ticketId ?? `cm-${currentLine}`;
      seenWakeTickets.add(ticketId);
      pendingCustodyByTicket.delete(ticketId);
      if (r.customType === 'loop-guard:notice') {
        normalizationStats.loop_guard_notices++;
        await host.emit('message_end', { message: { customType: 'loop-guard:notice', details: r.details } });
        observeCandidate({ type: 'loop_guard_notice' }, 'loop_guard');
      } else if (r.customType === 'omo-senpi:wake') {
        normalizationStats.wake_custom_messages++;
        if (rawWakeWithoutRpc) {
          await host.emit('message_end', { message: { customType: 'omo-senpi:wake', details: r.details } });
        } else {
          await deliverWake(unwrapWakeTasks(r.details));
        }
      }
      continue;
    }

    if (r.type === 'message' && r.message?.role === 'user') {
      host.entries.push({ type: 'message', id: r.id ?? `user-${currentLine}`, message: { role: 'user' } });
      await host.emit('input', { source: 'interactive', text: '' });
      continue;
    }

    if (r.type === 'message' && r.message?.role === 'assistant') {
      if (turnToolResults.length > 0) {
        normalizationStats.turn_ends++;
        await host.emit('turn_end', { toolResults: turnToolResults });
        observeCandidate({ type: 'turn_end' }, 'turn_end');
        turnToolResults = [];
      }
      const calls = (r.message.content ?? []).filter(part => part?.type === 'toolCall');
      for (const c of calls) {
        normalizationStats.tool_calls++;
        const input = c.arguments && typeof c.arguments === 'object' ? c.arguments : {};
        callArgsById.set(c.id, { name: c.name, input, callLine: currentLine });
        if (c.name === 'task') {
          const vals = [input.description, input.task_summary, input.name, input.prompt].filter(v => typeof v === 'string');
          if (vals.some(v => /^Todo\s+(\d+[a-z]?)\b/i.test(v.trim()))) normalizationStats.anchored_todo_matches++;
          if (vals.some(v => /\bTodo\s+(\d+[a-z]?)\b/i.test(v))) normalizationStats.unanchored_todo_matches++;
        }
        if (c.name === 'oracle_advisor') continue;
        if (skipEarlyCloseoutSignals && c.name === 'update_goal' && currentLine >= 4867 && currentLine <= 4872) continue;
        await host.emit('tool_call', {
          type: 'tool_call',
          toolCallId: c.id,
          toolName: c.name,
          input,
        });
        observeCandidate({
          type: 'tool_call',
          toolCallId: c.id,
          toolName: c.name,
          input,
        }, `call:${c.name}`);
      }
      if (calls.length === 0) {
        normalizationStats.turn_ends++;
        await host.emit('turn_end', { toolResults: [] });
        observeCandidate({ type: 'turn_end' }, 'turn_end_empty');
      }
      continue;
    }

    if (r.type === 'message' && r.message?.role === 'toolResult') {
      normalizationStats.tool_results++;
      const m = r.message;
      const callInfo = callArgsById.get(m.toolCallId);

      if (m.toolName === 'oracle_advisor') {
        if (skipEarlyCloseoutSignals && currentLine >= 4861 && currentLine <= 4866) {
          turnToolResults.push(m);
          continue;
        }
        const openBefore = ledger.state.job?.trigger_state?.todo_progress?.open ?? 0;
        const activeBgBefore = ledger.state.job?.trigger_state?.active_background_tasks?.length ?? 0;
        const res = await host.tools.get('oracle_advisor').execute(
          m.toolCallId,
          callInfo?.input ?? { action: 'finish_intent' },
        );
        observeCandidate({ type: 'finish_intent' }, 'finish_intent');
        finishIntentCalls.push({
          line: currentLine,
          status: res.details?.status ?? null,
          todo_open: openBefore,
          active_bg: activeBgBefore,
        });
        turnToolResults.push(m);
        continue;
      }

      if (skipEarlyCloseoutSignals && m.toolName === 'update_goal' && currentLine >= 4867 && currentLine <= 4872) {
        turnToolResults.push(m);
        continue;
      }

      if (m.toolName === 'eval' && Array.isArray(m.nestedCalls?.calls)) {
        for (const nc of m.nestedCalls.calls) {
          normalizationStats.eval_nested_calls++;
          const ncInput = nc.arguments && typeof nc.arguments === 'object' ? nc.arguments : {};
          await host.emit('tool_call', {
            type: 'tool_call',
            toolCallId: nc.id,
            toolName: nc.name,
            parentToolCallId: m.toolCallId,
            input: ncInput,
          });
          observeCandidate({
            type: 'tool_call',
            toolCallId: nc.id,
            toolName: nc.name,
            parentToolCallId: m.toolCallId,
            input: ncInput,
          }, `nested_call:${nc.name}`);

          const isErr = nc.status === 'error' || Boolean(nc.error);
          const ncResult = {
            type: 'tool_result',
            toolCallId: nc.id,
            toolName: nc.name,
            parentToolCallId: m.toolCallId,
            isError: isErr,
            content: typeof nc.error === 'string' ? [{ type: 'text', text: nc.error }] : [],
          };
          await host.emit('tool_result', ncResult);
          const trigs = observeCandidate(ncResult, `nested_res:${nc.name}`);

          if (name === 't1gj' && nc.name === 'bash' && isErr) {
            if (currentLine === 4673) {
              postEditProbe.first_failure_line = currentLine;
              postEditProbe.edit_revision_before_edits = candidateState.edit_revision;
            } else if (currentLine === 4699) {
              postEditProbe.second_failure_line = currentLine;
              postEditProbe.edit_revision_after_edits = candidateState.edit_revision;
              postEditProbe.second_failure_triggers = trigs.length;
              postEditProbe.predecessor_count_after_second = candidateState.predecessor?.count ?? null;
              postEditProbe.forgiven =
                postEditProbe.first_failure_line === 4673 &&
                postEditProbe.edits_between_lines.length >= 1 &&
                postEditProbe.edit_revision_after_edits > postEditProbe.edit_revision_before_edits &&
                trigs.length === 0 &&
                candidateState.predecessor?.count === 1;
            }
          }
        }
      }

      if (name === 't1gj' && m.toolName === 'edit' && !m.isError && currentLine > 4673 && currentLine < 4699) {
        postEditProbe.edits_between_lines.push(currentLine);
      }

      if (m.toolName === 'todo' && !m.isError && m.details?.phases) {
        normalizationStats.todo_tool_results++;
      }

      if (m.toolName === 'task' && !m.isError && m.details?.task_id) {
        const tid = m.details.task_id;
        taskEpochById.set(tid, m.details.run_epoch ?? 0);
        const todo = extractTodoLabel(callInfo?.input);
        const meta = { task_id: tid, todo, line: currentLine, subagent: callInfo?.input?.subagent_type ?? null };
        taskMetaById.set(tid, meta);
        taskMetaById.set(m.toolCallId, meta);
        const act = ensureTodoActivity(todo);
        if (act) {
          act.spawns++;
          act.tasks.push(tid);
        }
      }

      if (m.toolName === 'task_send' && !m.isError && m.details?.task_id) {
        const tid = m.details.task_id;
        if (Number.isSafeInteger(m.details.run_epoch)) {
          taskEpochById.set(tid, m.details.run_epoch);
        }
        const meta = taskMetaById.get(tid);
        if (meta) {
          taskMetaById.set(m.toolCallId, { ...meta, revived: m.details.kind === 'revived', line: currentLine });
          if (m.details.kind === 'revived') {
            const act = ensureTodoActivity(meta.todo);
            if (act) act.revivals++;
          }
        }
      }

      let details = m.details;
      if (!rawWakeWithoutRpc && m.toolName === 'task_output' &&
          details?.snapshot?.task_id && details.snapshot.run_epoch === undefined) {
        const ep = taskEpochById.get(details.snapshot.task_id);
        if (ep !== undefined) {
          details = { ...details, snapshot: { ...details.snapshot, run_epoch: ep } };
        }
      }

      const resultEvent = {
        type: 'tool_result',
        toolCallId: m.toolCallId,
        toolName: m.toolName,
        input: callInfo?.input,
        isError: m.isError,
        content: m.content,
        details,
        structuredContent: m.structuredContent,
        nestedCalls: m.nestedCalls,
      };

      const nudgesBefore = nudgesDelivered.length;
      const candBefore = candidateTriggers.length;
      await host.emit('tool_result', resultEvent);
      observeCandidate(resultEvent, `res:${m.toolName}`);

      if (m.toolName === 'brief') {
        const status = typeof callInfo?.input?.status === 'string'
          ? callInfo.input.status.toLowerCase()
          : null;
        let nudged = nudgesDelivered.length > nudgesBefore;
        let triggered = candidateTriggers.length > candBefore;

        // Negative self-test mutation: simulate an early brief(in_progress) misfire
        if (injectMutatedEarlyBrief && !mutatedEarlyBriefInjected && name === 't1gj' && status === 'in_progress') {
          mutatedEarlyBriefInjected = true;
          nudged = true;
          triggered = true;
          nudgesDelivered.push({
            line: currentLine,
            kind: 'completion',
            source: 'brief',
            error_class: null,
            progress_revision: ledger.state.job?.progress_revision ?? 0,
            todo_open: ledger.state.job?.trigger_state?.todo_progress?.open ?? 1,
            active_bg: ledger.state.job?.trigger_state?.active_background_tasks?.length ?? 0,
            mutated_misfire: true,
          });
        }

        briefCalls.push({
          call_line: callInfo?.callLine ?? null,
          result_line: currentLine,
          status,
          isError: Boolean(m.isError),
          todo_open: ledger.state.job?.trigger_state?.todo_progress?.open ?? null,
          nudged,
          triggered,
        });
      }

      turnToolResults.push(m);
    }
  }

  // Deliver any work-custody wake/notice that never had a paired custom_message
  for (const [, pending] of pendingCustodyByTicket) {
    if (pending.customType === 'loop-guard:notice') {
      await host.emit('message_end', { message: { customType: 'loop-guard:notice', details: pending.details } });
      observeCandidate({ type: 'loop_guard_notice' }, 'loop_guard_custody');
    } else if (pending.customType === 'omo-senpi:wake') {
      await deliverWake(unwrapWakeTasks(pending.details));
    }
  }

  if (turnToolResults.length > 0) {
    normalizationStats.turn_ends++;
    await host.emit('turn_end', { toolResults: turnToolResults });
    observeCandidate({ type: 'turn_end' }, 'turn_end_final');
  }

  const oracleEntries = host.entries.filter(e => e.customType === 'oracle-advisor');
  const natureEntries = host.entries.filter(e => e.customType === 'oracle-advisor-nature');
  const triggerStateRows = oracleEntries.filter(e => e.data?.type === 'trigger_state_recorded');
  const triggerByEventType = {};
  for (const row of triggerStateRows) {
    const ev = row.data?.event ?? row.data?.delta?.event;
    const key = ev ? `${ev.type}${ev.toolName ? `:${ev.toolName}` : ''}` : 'snapshot';
    triggerByEventType[key] = (triggerByEventType[key] ?? 0) + 1;
  }

  // Cold-reload parity check through JSON serialization roundtrip
  const coldEntries = JSON.parse(JSON.stringify(host.entries));
  const replayedState = replayLedger(coldEntries);
  const liveState = ledger.state;
  const coldReloadParity = isDeepStrictEqual(replayedState, liveState);

  const natureBeforeReload = getNature(sessionId, 'work');
  nature.restore(coldEntries, host.ctx, { branchSwitch: false });
  const natureAfterReload = getNature(sessionId, 'work');
  const natureReloadParity = natureBeforeReload === natureAfterReload;

  const finalTriggerState = liveState.job?.trigger_state ?? null;

  return {
    trace: name,
    total_source_lines: rawLines.length,
    non_oracle_source_rows: nonOracleRows,
    baseline_oracle_advisor_rows: baselineOracleAdvisorRows,
    baseline_trigger_state_recorded: baselineTriggerStateRecorded,
    gen8_oracle_advisor_rows: oracleEntries.length,
    gen8_nature_rows: natureEntries.length,
    gen8_trigger_state_recorded: triggerStateRows.length,
    gen8_trigger_breakdown: triggerByEventType,
    gen8_total_journal_share_pct: round2(
      (oracleEntries.length / (nonOracleRows + oracleEntries.length)) * 100,
    ),
    gen8_total_with_nature_share_pct: round2(
      ((oracleEntries.length + natureEntries.length) / (nonOracleRows + oracleEntries.length + natureEntries.length)) * 100,
    ),
    cold_reload_ledger_parity: coldReloadParity,
    cold_reload_nature_parity: natureReloadParity,
    normalization_stats: {
      ...normalizationStats,
      work_custody_deduped_by_ticket: seenCustodyTickets.size - pendingCustodyByTicket.size,
      work_custody_unpaired_fallback: pendingCustodyByTicket.size,
    },
    driver,
    final_model: currentModel,
    final_todo_progress: finalTriggerState?.todo_progress ?? null,
    final_active_background_tasks: finalTriggerState?.active_background_tasks ?? [],
    final_pending_verifier_fix: finalTriggerState?.pending_verifier_fix ?? null,
    brief_summary: {
      total: briefCalls.length,
      in_progress: briefCalls.filter(b => b.status === 'in_progress').length,
      early_brief_fires: briefCalls.filter(b =>
        (b.status !== 'done' || b.isError || (b.todo_open ?? 0) > 0) && (b.nudged || b.triggered),
      ).length,
      non_in_progress_calls: briefCalls.filter(b => b.status !== 'in_progress'),
    },
    finish_intent_summary: {
      total: finishIntentCalls.length,
      by_status: finishIntentCalls.reduce((acc, item) => {
        acc[item.status] = (acc[item.status] ?? 0) + 1;
        return acc;
      }, {}),
      nudges_while_todos_open: finishIntentCalls.filter(x => x.todo_open > 0 && x.status === 'nudge').length,
      nudges_while_workers_active: finishIntentCalls.filter(x => x.active_bg > 0 && x.status === 'nudge').length,
      calls_when_todos_closed: finishIntentCalls.filter(x => x.todo_open === 0),
    },
    nudges_delivered: nudgesDelivered,
    candidate_triggers: candidateTriggers,
    todo_ground_truth: Object.fromEntries([...todoActivity.entries()].sort()),
    post_edit_probe_L4673_L4699: name === 't1gj' ? postEditProbe : null,
  };
}

export function evaluateKpis({ t1gj, t1g2, t1gjBriefOnly, routingTable }) {
  // KPI 1: 0 early brief fires & 0 mid-turn finish_intent nudges while todos open; L4859-4860 ignored
  const l4859Brief = t1gj.brief_summary.non_in_progress_calls.find(
    b => b.call_line === 4859 && b.result_line === 4860,
  );
  const kpi1 = {
    t1gj_early_brief_fires: t1gj.brief_summary.early_brief_fires,
    t1g2_early_brief_fires: t1g2.brief_summary.early_brief_fires,
    t1gj_open_todo_finish_intent_nudges: t1gj.finish_intent_summary.nudges_while_todos_open,
    t1g2_open_todo_finish_intent_nudges: t1g2.finish_intent_summary.nudges_while_todos_open,
    t1gj_failed_brief_L4859_4860_verified_ignored: Boolean(
      l4859Brief && l4859Brief.status === 'completed' && l4859Brief.isError === true &&
      !l4859Brief.nudged && !l4859Brief.triggered,
    ),
    pass: false,
  };
  kpi1.pass =
    kpi1.t1gj_early_brief_fires === 0 &&
    kpi1.t1g2_early_brief_fires === 0 &&
    kpi1.t1gj_open_todo_finish_intent_nudges === 0 &&
    kpi1.t1g2_open_todo_finish_intent_nudges === 0 &&
    kpi1.t1gj_failed_brief_L4859_4860_verified_ignored;

  // KPI 2: t1gj completion fires ONLY after all todos close at L4873-4876 brief(done) (isError:false); t1g2 emits 0 completion nudges
  const l4873Brief = t1gj.brief_summary.non_in_progress_calls.find(
    b => b.call_line === 4873 && b.result_line === 4876,
  );
  const t1gjCompletionNudges = t1gj.nudges_delivered.filter(n => n.kind === 'completion');
  const t1gjCompletionCandidates = t1gj.candidate_triggers.filter(c => c.kind === 'completion');
  const t1gjBriefCandidates = t1gjCompletionCandidates.filter(c => c.source === 'brief');
  const t1gjBriefOnlyNudges = t1gjBriefOnly.nudges_delivered.filter(n => n.kind === 'completion');
  const t1g2CompletionNudges = t1g2.nudges_delivered.filter(n => n.kind === 'completion');
  const t1g2CompletionCandidates = t1g2.candidate_triggers.filter(c => c.kind === 'completion');

  const kpi2 = {
    t1gj_all_todos_closed_before_completion: t1gjCompletionNudges.length === 1 &&
      t1gjCompletionNudges.every(n => n.todo_open === 0 && n.active_bg === 0 && n.line > 4860),
    t1gj_full_replay_completion_nudge: t1gjCompletionNudges[0] ?? null,
    t1gj_completion_candidate_lines: t1gjCompletionCandidates.map(c => ({ line: c.line, source: c.source })),
    t1gj_brief_completion_lines: t1gjBriefCandidates.map(c => c.line),
    t1gj_brief_L4873_4876_is_done_ok: Boolean(
      l4873Brief && l4873Brief.status === 'done' && l4873Brief.isError === false && l4873Brief.triggered === true,
    ),
    t1gj_brief_only_closeout_nudge: t1gjBriefOnlyNudges[0] ?? null,
    t1g2_completion_nudges: t1g2CompletionNudges.length,
    t1g2_completion_candidates: t1g2CompletionCandidates.length,
    t1g2_final_todo_progress: t1g2.final_todo_progress,
    t1g2_final_active_workers: t1g2.final_active_background_tasks,
    pass: false,
  };
  kpi2.pass =
    kpi2.t1gj_all_todos_closed_before_completion &&
    kpi2.t1gj_brief_L4873_4876_is_done_ok &&
    kpi2.t1gj_brief_completion_lines.length === 1 &&
    kpi2.t1gj_brief_completion_lines[0] === 4876 &&
    kpi2.t1gj_brief_only_closeout_nudge?.line === 4876 &&
    kpi2.t1gj_brief_only_closeout_nudge?.source === 'brief' &&
    kpi2.t1g2_completion_nudges === 0 &&
    kpi2.t1g2_completion_candidates === 0 &&
    (t1g2.final_todo_progress?.open ?? 0) > 0 &&
    t1g2.final_active_background_tasks.length >= 1;

  // KPI 3: Loop/reject hits detected on both t1gj & t1g2, 0% FP on 1-pass Todos (t1gj Todos 5/10/11/12), post-edit forgiveness L4690-4695
  const t1gjFailureCandidates = t1gj.candidate_triggers.filter(c => c.kind !== 'completion');
  const t1g2FailureCandidates = t1g2.candidate_triggers.filter(c => c.kind !== 'completion');
  const t1gjLoopRejectHits = t1gjFailureCandidates.filter(c =>
    ['verifier_reject_streak', 'task_retry_loop'].includes(c.kind),
  );
  const t1g2LoopRejectHits = t1g2FailureCandidates.filter(c =>
    ['verifier_reject_streak', 'task_retry_loop'].includes(c.kind),
  );

  // Ground-truth 1-pass Todos in t1gj (0 revivals, 0 rejects)
  const true1PassTodos = Object.entries(t1gj.todo_ground_truth)
    .filter(([, act]) => act.revivals === 0 && act.rejects === 0)
    .map(([todo]) => todo);
  const true1PassFpHits = t1gjFailureCandidates.filter(c =>
    true1PassTodos.includes(c.owner_todo) || c.involved_todos.some(t => true1PassTodos.includes(t)),
  );

  // Detailed audit of plan-named Todos 5, 10, 11, 12
  const namedTodos = ['todo:5', 'todo:10', 'todo:11', 'todo:12'];
  const namedTodoAudit = Object.fromEntries(namedTodos.map(todo => {
    const gt = t1gj.todo_ground_truth[todo] ?? { spawns: 0, revivals: 0, rejects: 0, confirmed: 0, tasks: [] };
    const ownedHits = t1gjFailureCandidates.filter(c => c.owner_todo === todo);
    const involvedHits = t1gjFailureCandidates.filter(c => c.involved_todos.includes(todo));
    const truly1Pass = gt.revivals === 0 && gt.rejects === 0;
    return [todo, {
      truly_1pass_in_jsonl: truly1Pass,
      spawns: gt.spawns,
      revivals: gt.revivals,
      rejects: gt.rejects,
      confirmed: gt.confirmed,
      owned_triggers: ownedHits.map(h => ({ line: h.line, kind: h.kind })),
      involved_triggers: involvedHits.map(h => ({ line: h.line, kind: h.kind, owner_todo: h.owner_todo })),
    }];
  }));

  const kpi3 = {
    t1gj_loop_reject_candidate_hits: t1gjLoopRejectHits.length,
    t1gj_all_failure_candidate_hits: t1gjFailureCandidates.length,
    t1gj_failure_nudges_delivered: t1gj.nudges_delivered.filter(n => n.kind === 'failure').length,
    t1g2_loop_reject_candidate_hits: t1g2LoopRejectHits.length,
    t1g2_all_failure_candidate_hits: t1g2FailureCandidates.length,
    t1g2_failure_nudges_delivered: t1g2.nudges_delivered.filter(n => n.kind === 'failure').length,
    true_1pass_todos_in_t1gj: true1PassTodos,
    true_1pass_false_positives: true1PassFpHits.length,
    true_1pass_fp_rate_pct: true1PassTodos.length ? round2((true1PassFpHits.length / true1PassTodos.length) * 100) : 0,
    plan_named_todos_5_10_11_12_audit: namedTodoAudit,
    post_edit_forgiveness_L4690_4695: t1gj.post_edit_probe_L4673_L4699,
    pass: false,
  };
  // Strict evaluation: every truly 1-pass Todo has 0% FP, Todo 5 has 0 owned triggers,
  // Todo 11 & 12 have 0 triggers, loop/reject hits present on both t1gj & t1g2, and post-edit forgiveness verified.
  // Note: Todo 10 is empirically NOT 1-pass in t1gj (2x needs-fix + 2x task_send revivals on st_01a2c51d).
  kpi3.pass =
    kpi3.t1gj_loop_reject_candidate_hits > 0 &&
    kpi3.t1g2_loop_reject_candidate_hits > 0 &&
    kpi3.true_1pass_false_positives === 0 &&
    namedTodoAudit['todo:11'].involved_triggers.length === 0 &&
    namedTodoAudit['todo:12'].involved_triggers.length === 0 &&
    namedTodoAudit['todo:5'].owned_triggers.length === 0 &&
    Boolean(t1gj.post_edit_probe_L4673_L4699?.forgiven);

  // KPI 4: trigger_state_recorded drop >= 80% vs baseline (t1gj: 1860, t1g2: 1419)
  // AND total share <= 8.0% (<= 255 rows t1gj, <= 245 rows t1g2) with cold-reload replayLedger parity
  const t1gjBase = DEFAULT_INPUTS.t1gj.baseline_trigger_state_recorded;
  const t1g2Base = DEFAULT_INPUTS.t1g2.baseline_trigger_state_recorded;
  const t1gjDropPct = round2(((t1gjBase - t1gj.gen8_trigger_state_recorded) / t1gjBase) * 100);
  const t1g2DropPct = round2(((t1g2Base - t1g2.gen8_trigger_state_recorded) / t1g2Base) * 100);

  const kpi4 = {
    t1gj: {
      baseline_trigger_state_recorded: t1gjBase,
      source_verified_baseline: t1gj.baseline_trigger_state_recorded,
      gen8_trigger_state_recorded: t1gj.gen8_trigger_state_recorded,
      drop_pct: t1gjDropPct,
      drop_ge_80: t1gjDropPct >= 80.0,
      gen8_total_oracle_rows: t1gj.gen8_oracle_advisor_rows,
      max_allowed_rows: DEFAULT_INPUTS.t1gj.max_total_oracle_rows,
      rows_le_cap: t1gj.gen8_oracle_advisor_rows <= DEFAULT_INPUTS.t1gj.max_total_oracle_rows,
      total_share_pct: t1gj.gen8_total_journal_share_pct,
      share_le_8_pct: t1gj.gen8_total_journal_share_pct <= 8.0,
      cold_reload_ledger_parity: t1gj.cold_reload_ledger_parity,
      cold_reload_nature_parity: t1gj.cold_reload_nature_parity,
      trigger_breakdown: t1gj.gen8_trigger_breakdown,
    },
    t1g2: {
      baseline_trigger_state_recorded: t1g2Base,
      source_verified_baseline: t1g2.baseline_trigger_state_recorded,
      gen8_trigger_state_recorded: t1g2.gen8_trigger_state_recorded,
      drop_pct: t1g2DropPct,
      drop_ge_80: t1g2DropPct >= 80.0,
      gen8_total_oracle_rows: t1g2.gen8_oracle_advisor_rows,
      max_allowed_rows: DEFAULT_INPUTS.t1g2.max_total_oracle_rows,
      rows_le_cap: t1g2.gen8_oracle_advisor_rows <= DEFAULT_INPUTS.t1g2.max_total_oracle_rows,
      total_share_pct: t1g2.gen8_total_journal_share_pct,
      share_le_8_pct: t1g2.gen8_total_journal_share_pct <= 8.0,
      cold_reload_ledger_parity: t1g2.cold_reload_ledger_parity,
      cold_reload_nature_parity: t1g2.cold_reload_nature_parity,
      trigger_breakdown: t1g2.gen8_trigger_breakdown,
    },
    pass: false,
  };
  kpi4.pass =
    kpi4.t1gj.drop_ge_80 &&
    kpi4.t1gj.rows_le_cap &&
    kpi4.t1gj.share_le_8_pct &&
    kpi4.t1gj.cold_reload_ledger_parity &&
    kpi4.t1g2.drop_ge_80 &&
    kpi4.t1g2.rows_le_cap &&
    kpi4.t1g2.share_le_8_pct &&
    kpi4.t1g2.cold_reload_ledger_parity;

  // KPI 5: 0 retired providers, 0% default-GPT on standard routes (by_agent/by_family/completion),
  // simulated resolveAdvisor GPT ratio <= 25% across replay candidate triggers
  const routingValidation = validateRouting(routingTable);
  const routingSerialized = JSON.stringify(routingTable);
  const retiredMatches = routingSerialized.match(new RegExp(RETIRED_PROVIDER_RE.source, 'gi')) ?? [];

  const defaultGptViolations = [];
  for (const [agent, mapping] of Object.entries(routingTable.by_agent ?? {})) {
    for (const kind of ['work', 'completion']) {
      if (isGptProfile(routingTable, mapping?.[kind])) {
        defaultGptViolations.push(`by_agent.${agent}.${kind}=${mapping[kind]}`);
      }
    }
  }
  for (const [family, mapping] of Object.entries(routingTable.by_family ?? {})) {
    for (const kind of ['work', 'completion']) {
      if (isGptProfile(routingTable, mapping?.[kind])) {
        defaultGptViolations.push(`by_family.${family}.${kind}=${mapping[kind]}`);
      }
    }
  }

  const allCandidates = [...t1gj.candidate_triggers, ...t1g2.candidate_triggers];
  const bySource = { by_nature: 0, by_agent: 0, by_family: 0, escalation: 0, main_pick: 0, legacy: 0 };
  const byProfile = {};
  let gptCandidateCount = 0;
  for (const cand of allCandidates) {
    bySource[cand.advisor_source] = (bySource[cand.advisor_source] ?? 0) + 1;
    const p = cand.advisor_profile ?? 'null';
    byProfile[p] = (byProfile[p] ?? 0) + 1;
    if (cand.advisor_is_gpt) gptCandidateCount++;
  }
  const simulatedGptRatioPct = allCandidates.length
    ? round2((gptCandidateCount / allCandidates.length) * 100)
    : 0;

  const kpi5 = {
    routing_table_valid: routingValidation.valid,
    retired_provider_hits: retiredMatches.length,
    default_gpt_standard_route_violations: defaultGptViolations,
    default_gpt_standard_route_pct: defaultGptViolations.length === 0 ? 0 : 100,
    simulated_candidate_triggers_total: allCandidates.length,
    simulated_candidate_gpt_count: gptCandidateCount,
    simulated_gpt_ratio_pct: simulatedGptRatioPct,
    simulated_gpt_ratio_le_25_pct: simulatedGptRatioPct <= 25.0,
    source_counts: {
      by_nature: bySource.by_nature,
      by_agent: bySource.by_agent,
      by_family: bySource.by_family,
      escalation: bySource.escalation,
      main_pick: bySource.main_pick,
      legacy: bySource.legacy,
    },
    profile_counts: byProfile,
    source_real_consults: 0,
    live_10_session_gpt_share_kpi: LIVE_GPT_SHARE_HOLD_NOTE,
    pass: false,
  };
  kpi5.pass =
    kpi5.routing_table_valid &&
    kpi5.retired_provider_hits === 0 &&
    kpi5.default_gpt_standard_route_violations.length === 0 &&
    kpi5.simulated_candidate_triggers_total > 0 &&
    kpi5.simulated_gpt_ratio_le_25_pct;

  const kpis = {
    kpi_1_no_early_brief_or_open_todo_finish_intent: kpi1,
    kpi_2_completion_gating_t1gj_and_t1g2: kpi2,
    kpi_3_loop_reject_detection_and_zero_1pass_fp: kpi3,
    kpi_4_journal_bloat_reduction_and_reload_parity: kpi4,
    kpi_5_routing_hygiene_and_simulated_gpt_ratio: kpi5,
  };

  const failingKpis = Object.entries(kpis)
    .filter(([, value]) => !value.pass)
    .map(([key]) => key);

  return { kpis, all_kpis_pass: failingKpis.length === 0, failing_kpis: failingKpis };
}

// --- Synthetic Suites (in-memory / disposable tempDir only, 0 provider calls) ---

async function runSyntheticCompaction() {
  const fullEntries = [
    { type: 'custom', id: 'e1', customType: 'oracle-advisor', data: { type: 'job_opened', job_id: 'J1', job_epoch: 1 } },
    { type: 'custom', id: 'e2', customType: 'oracle-advisor', data: { type: 'consult_admitted', job_id: 'J1', job_epoch: 1, request_id: 'r1', kind: 'work', slot: 'work' } },
    { type: 'custom', id: 'e3', customType: 'oracle-advisor', data: { type: 'consult_dispatched', job_id: 'J1', job_epoch: 1, request_id: 'r1' } },
    { type: 'custom', id: 'e4', customType: 'oracle-advisor', data: { type: 'consult_native_result', request_id: 'r1', native_attempt: '1', native_result: { model_called: true, task_id: 'ot-1' } } },
    { type: 'custom', id: 'e5', customType: 'oracle-advisor', data: { type: 'consult_finished', job_id: 'J1', job_epoch: 1, request_id: 'r1', kind: 'work', status: 'answered', verdict: 'CONTINUE' } },
    { type: 'compaction', id: 'c1', summary: 'compacted-tail' },
    { type: 'custom', id: 'e6', customType: 'oracle-advisor', data: { type: 'progress_recorded', job_id: 'J1', revision: 7 } },
  ];
  const compactedTail = fullEntries.slice(5);

  const syncSm = {
    getBranch: () => compactedTail,
    getFullBranch: () => fullEntries,
  };
  const asyncSm = {
    getBranch: async () => compactedTail,
    getFullBranch: async () => fullEntries,
  };

  const fullSync = readBranch(syncSm, { full: true });
  const tailSync = readBranch(syncSm, { full: false });
  const fullAsync = await readBranch(asyncSm, { full: true });
  const anchored = readBranch(syncSm, { full: true, fromId: 'e5' });

  let missingAnchorCode = null;
  try {
    readBranch(syncSm, { full: true, fromId: 'nonexistent-anchor' });
  } catch (err) {
    missingAnchorCode = err?.code ?? null;
  }

  const replayedFull = replayLedger(fullAsync);
  const replayedTail = replayLedger(tailSync);

  const pass =
    fullSync.length === 7 &&
    tailSync.length === 2 &&
    fullAsync.length === 7 &&
    anchored.length === 5 &&
    anchored.at(-1)?.id === 'e5' &&
    missingAnchorCode === 'branch_unavailable' &&
    replayedFull.job?.job_id === 'J1' &&
    replayedFull.job?.counters?.consults === 1 &&
    replayedFull.job?.progress_revision === 7 &&
    replayedTail.job === null;

  return {
    full_branch_len: fullAsync.length,
    compacted_tail_len: tailSync.length,
    anchored_len: anchored.length,
    missing_anchor_code: missingAnchorCode,
    replayed_full_job_id: replayedFull.job?.job_id ?? null,
    replayed_full_consults: replayedFull.job?.counters?.consults ?? null,
    replayed_tail_job: replayedTail.job,
    pass,
  };
}

async function runSyntheticBranchFork() {
  const sessionId = 'synth-branch-fork';
  const host = createReplayHost({ sessionId, cwd: ROOT });
  const ledger = createLedger(host.pi);
  const runtime = {
    generation: 1,
    ledger,
    getSessionStatus: () => 'lead',
    transport: { running: false },
    registerTool: def => host.pi.registerTool(def),
  };
  const nature = registerNature(host.pi, runtime);

  const common = [
    { type: 'custom', id: 'root-1', customType: 'primary-agent/v1', data: { schemaVersion: 1, agentId: 'atlas' } },
  ];
  const branchA = [
    ...common,
    { type: 'custom', id: 'a1', customType: 'oracle-advisor', data: { type: 'job_opened', job_id: 'J1', job_epoch: 1 } },
    { type: 'custom', id: 'a2', customType: 'oracle-advisor-nature', data: { v: 1, nature: 'visual_ui_3d', sequence: 1, job_id: 'J1', job_epoch: 1 } },
    { type: 'custom', id: 'a3', customType: 'senpi.todo-state', data: { phases: [{ name: 'P1', tasks: [{ status: 'pending' }, { status: 'in_progress' }] }] } },
    { type: 'custom', id: 'a4', customType: 'oracle-advisor', data: { type: 'consult_admitted', job_id: 'J1', job_epoch: 1, request_id: 'req-a', kind: 'work', slot: 'work' } },
    { type: 'custom', id: 'a5', customType: 'oracle-advisor', data: { type: 'consult_native_result', request_id: 'req-a', native_attempt: '1', native_result: { model_called: true, task_id: 'ot-a' } } },
    { type: 'custom', id: 'a6', customType: 'oracle-advisor', data: { type: 'consult_finished', job_id: 'J1', job_epoch: 1, request_id: 'req-a', kind: 'work', status: 'answered', verdict: 'CONTINUE' } },
  ];
  const branchB = [
    ...common,
    { type: 'custom', id: 'b1', customType: 'oracle-advisor', data: { type: 'job_opened', job_id: 'J2', job_epoch: 1 } },
    { type: 'custom', id: 'b2', customType: 'oracle-advisor-nature', data: { v: 1, nature: 'lowlevel_debug', sequence: 1, job_id: 'J2', job_epoch: 1 } },
    { type: 'custom', id: 'b3', customType: 'senpi.todo-state', data: { phases: [{ name: 'P1', tasks: [{ status: 'done' }] }] } },
  ];
  const allEntries = [...branchA, ...branchB.slice(1)];

  ledger.rebuild(branchA, allEntries);
  nature.restore(branchA, host.ctx, { branchSwitch: false });
  const snapA1 = {
    job_id: ledger.state.job?.job_id,
    open_todos: ledger.state.job?.trigger_state?.todo_progress?.open,
    nature: getNature(sessionId, 'work'),
    consults: ledger.state.job?.counters?.consults,
  };

  // Switch to Branch B (session_tree)
  ledger.rebuild(branchB, allEntries);
  nature.restore(branchB, host.ctx, { branchSwitch: true });
  const snapB = {
    job_id: ledger.state.job?.job_id,
    open_todos: ledger.state.job?.trigger_state?.todo_progress?.open,
    nature: getNature(sessionId, 'work'),
    consults: ledger.state.job?.counters?.consults,
    canonical_req_a_retained: Boolean(ledger.state.requests['req-a']?.counted),
  };

  // Switch back to Branch A
  ledger.rebuild(branchA, allEntries);
  nature.restore(branchA, host.ctx, { branchSwitch: true });
  const snapA2 = {
    job_id: ledger.state.job?.job_id,
    open_todos: ledger.state.job?.trigger_state?.todo_progress?.open,
    nature: getNature(sessionId, 'work'),
    consults: ledger.state.job?.counters?.consults,
  };

  const pass =
    snapA1.job_id === 'J1' && snapA1.open_todos === 2 && snapA1.nature === 'visual_ui_3d' && snapA1.consults === 1 &&
    snapB.job_id === 'J2' && snapB.open_todos === 0 && snapB.nature === 'lowlevel_debug' && snapB.consults === 0 &&
    snapB.canonical_req_a_retained === true &&
    isDeepStrictEqual(snapA1, snapA2);

  return { branch_a: snapA1, branch_b: snapB, branch_a_roundtrip: snapA2, pass };
}

function createIsolatedConsultEnv(routingTable) {
  const home = mkdtempSync(join(tmpdir(), 'oracle-shadow-replay-'));
  const cwd = join(home, 'work');
  const agentDir = join(home, 'agent');
  mkdirSync(join(cwd, '.omo'), { recursive: true });
  writeFileSync(
    join(cwd, '.omo', 'omo.jsonc'),
    JSON.stringify({ '[native]': { agents: { oracle: { tools: { read: true } } } } }),
  );
  mkdirSync(join(agentDir, 'oracle-advisor'), { recursive: true });
  writeFileSync(join(agentDir, 'oracle-advisor', 'routing.v2.json'), JSON.stringify(routingTable));
  return { home, cwd, agentDir, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

async function runSyntheticUnavailableStorm(routingTable) {
  const env = createIsolatedConsultEnv(routingTable);
  try {
    const host = createReplayHost({
      sessionId: 'synth-unavailable-storm',
      cwd: env.cwd,
      model: { provider: 'dori-google', id: 'gemini-helium' },
    });
    const ledger = createLedger(host.pi);
    ledger.append({ type: 'job_opened', job_id: 'J1', job_epoch: 1 });

    let phase = 'unpaid';
    let dispatches = 0;
    const runtime = {
      generation: 1,
      ledger,
      getSessionStatus: () => 'lead',
      registerTool: def => host.pi.registerTool(def),
      transport: {
        running: false,
        async consult(args) {
          args.beforeDispatch?.();
          dispatches++;
          const res = phase === 'unpaid'
            ? { status: 'unavailable', model_called: false, path: 'spawn' }
            : { status: 'unavailable', model_called: true, path: 'spawn', oracle_task_id: `ot-${dispatches}` };
          ledger.captureNativeResult(args.request_id, '1', res);
          return res;
        },
      },
    };
    registerConsultTool(host.pi, runtime, {
      agentDir: () => env.agentDir,
      getDriver: () => ({ agentId: 'atlas' }),
    });
    const consultTool = host.tools.get('oracle_consult');
    const invoke = id => consultTool.execute(id, { kind: 'work', question: 'Diagnose repeated failure.' }, undefined, undefined, host.ctx);

    let cooldownRefusals = 0;
    let capExhaustedRefusals = 0;
    let minRemaining = CONSULT_CAP;
    let maxRemaining = 0;

    // Sub-storm A: 175 calls with model_called=false (2 dispatches -> 173 backoff_cooldown refusals, including after cold rebuild)
    ledger.append({ type: 'trigger_state_recorded', state: { nudger_tool_turn: 10 } });
    for (let i = 1; i <= 175; i++) {
      if (i === 90) ledger.rebuild(JSON.parse(JSON.stringify(host.entries)));
      const res = await invoke(`storm-a-${i}`);
      const rem = res.details?.calls_remaining;
      minRemaining = Math.min(minRemaining, rem);
      maxRemaining = Math.max(maxRemaining, rem);
      if (res.details?.reason === 'backoff_cooldown') cooldownRefusals++;
    }
    const dispatchesAfterA = dispatches;

    // Advance tool turn past cooldown window (5 turns) and switch to model_called=true to prove cap_exhausted durability
    phase = 'paid';
    for (let i = 1; i <= 100; i++) {
      // Advance turns by +6 on the first 3 dispatches so cooldown doesn't mask cap_exhausted
      if (i <= 4) {
        ledger.append({ type: 'trigger_state_recorded', state: { nudger_tool_turn: 20 + i * 6 } });
      }
      if (i === 50) ledger.rebuild(JSON.parse(JSON.stringify(host.entries)));
      const res = await invoke(`storm-b-${i}`);
      const rem = res.details?.calls_remaining;
      minRemaining = Math.min(minRemaining, rem);
      maxRemaining = Math.max(maxRemaining, rem);
      if (res.details?.status === 'cap_exhausted') capExhaustedRefusals++;
    }

    const totalRequests = Object.keys(ledger.state.requests).length;
    const coldParity = isDeepStrictEqual(replayLedger(JSON.parse(JSON.stringify(host.entries))), ledger.state);

    const pass =
      totalRequests === 275 &&
      dispatchesAfterA === 2 &&
      cooldownRefusals === 173 &&
      dispatches === 2 + WORK_CONSULTS &&
      capExhaustedRefusals === 100 - WORK_CONSULTS &&
      minRemaining >= 1 &&
      maxRemaining <= CONSULT_CAP &&
      ledger.state.job.counters.work === WORK_CONSULTS &&
      coldParity;

    return {
      total_storm_calls: totalRequests,
      phase_a_dispatches: dispatchesAfterA,
      phase_a_backoff_cooldown_refusals: cooldownRefusals,
      total_dispatches: dispatches,
      phase_b_cap_exhausted_refusals: capExhaustedRefusals,
      calls_remaining_bounds: [minRemaining, maxRemaining],
      cold_reload_parity: coldParity,
      pass,
    };
  } finally {
    env.cleanup();
  }
}

async function runSyntheticZeroWorkerOpenTodoFinishIntent() {
  const host = createReplayHost({ sessionId: 'synth-zero-worker-finish', cwd: ROOT });
  const ledger = createLedger(host.pi);
  const runtime = {
    generation: 1,
    ledger,
    getSessionStatus: () => 'lead',
    transport: { running: false },
    registerTool: def => host.pi.registerTool(def),
  };
  registerNudger(host.pi, runtime, { agentDir: () => null });
  await host.emit('session_start', {});
  ledger.append({ type: 'job_opened', job_id: 'J1', job_epoch: 1 });

  // Spawn and complete a worker so 0 background workers remain
  host.emitRpc(RPC_CHANNEL, {
    name: 'omo.task.updated',
    data: { parent_session_id: 'synth-zero-worker-finish', tasks: [{ task_id: 'w1', run_epoch: 1, status: 'running' }] },
  });
  host.emitRpc(RPC_CHANNEL, {
    name: 'omo.task.updated',
    data: { parent_session_id: 'synth-zero-worker-finish', tasks: [{ task_id: 'w1', run_epoch: 1, status: 'completed' }] },
  });

  const finishTool = host.tools.get('oracle_advisor');

  // Case A: 0 workers, 2/5 todos done (3 open -> <80%) -> not_ready, 0 nudges
  await host.emit('tool_result', {
    type: 'tool_result', toolCallId: 'todo-a', toolName: 'todo', isError: false,
    details: { phases: [{ name: 'Wave 1', tasks: [{ status: 'done' }, { status: 'done' }, { status: 'pending' }, { status: 'pending' }, { status: 'pending' }] }] },
  });
  const resA = await finishTool.execute('fi-a', { action: 'finish_intent' });
  const nudgesAfterA = ledger.state.job.counters.nudges;

  // Case B: 0 workers, 4/5 todos done (1 open -> >=80% milestone) -> milestone_armed, 0 nudges
  await host.emit('tool_result', {
    type: 'tool_result', toolCallId: 'todo-b', toolName: 'todo', isError: false,
    details: { phases: [{ name: 'Wave 1', tasks: [{ status: 'done' }, { status: 'done' }, { status: 'done' }, { status: 'done' }, { status: 'in_progress' }] }] },
  });
  const resB = await finishTool.execute('fi-b', { action: 'finish_intent' });
  const nudgesAfterB = ledger.state.job.counters.nudges;

  // Case C: 0 workers, 5/5 todos done (0 open) -> nudge, 1 nudge
  await host.emit('tool_result', {
    type: 'tool_result', toolCallId: 'todo-c', toolName: 'todo', isError: false,
    details: { phases: [{ name: 'Wave 1', tasks: [{ status: 'done' }, { status: 'done' }, { status: 'done' }, { status: 'done' }, { status: 'done' }] }] },
  });
  const resC = await finishTool.execute('fi-c', { action: 'finish_intent' });
  const nudgesAfterC = ledger.state.job.counters.nudges;

  const pass =
    ledger.state.job.trigger_state.active_background_tasks.length === 0 &&
    resA.details?.status === 'not_ready' && nudgesAfterA === 0 &&
    resB.details?.status === 'milestone_armed' && nudgesAfterB === 0 &&
    resC.details?.status === 'nudge' && nudgesAfterC === 1;

  return {
    case_a_2of5_open: { status: resA.details?.status, nudges: nudgesAfterA },
    case_b_4of5_milestone: { status: resB.details?.status, nudges: nudgesAfterB },
    case_c_5of5_closed: { status: resC.details?.status, nudges: nudgesAfterC },
    pass,
  };
}

async function runSyntheticOneShotEscalation(routingTable) {
  const env = createIsolatedConsultEnv(routingTable);
  try {
    const host = createReplayHost({
      sessionId: 'synth-one-shot-escalation',
      cwd: env.cwd,
      model: { provider: 'dori-google', id: 'gemini-helium' },
    });
    const ledger = createLedger(host.pi);
    ledger.append({ type: 'job_opened', job_id: 'J1', job_epoch: 1 });

    const observed = [];
    const runtime = {
      generation: 1,
      ledger,
      getSessionStatus: () => 'lead',
      registerTool: def => host.pi.registerTool(def),
      transport: {
        running: false,
        async consult(args) {
          args.beforeDispatch?.();
          observed.push({
            request_id: args.request_id,
            profile: args.advisor?.profile ?? null,
            model: args.advisor?.model ?? null,
            source: args.advisor?.source ?? null,
          });
          const res = {
            status: 'answered',
            answer: '{"verdict":"CONTINUE","reasons":[{"text":"Proceed carefully."}]}',
            model_called: true,
            path: 'spawn',
            oracle_task_id: `ot-${observed.length}`,
            usage_status: 'actual',
            input_tokens: 10,
            output_tokens: 5,
            reasoning_tokens: 0,
          };
          ledger.captureNativeResult(args.request_id, '1', res);
          return res;
        },
      },
    };
    registerConsultTool(host.pi, runtime, {
      agentDir: () => env.agentDir,
      getDriver: () => ({ agentId: 'atlas' }),
      getNature: () => 'neutral',
    });
    const consultTool = host.tools.get('oracle_consult');
    const recordFailure = callId => ledger.append({
      type: 'trigger_state_recorded',
      state: { predecessor: { outcome: 'failure', key: 'npm-test-suite', error_class: 'exit:1', tool_call_id: callId } },
    });

    // 1st work consult -> claude (standard by_agent)
    recordFailure('call-1');
    await consultTool.execute('esc-1', { kind: 'work', question: 'First failure check.' }, undefined, undefined, host.ctx);

    // 2nd recurrence of same failure_digest -> escalates ONCE to astra-xhigh
    recordFailure('call-2');
    ledger.rebuild(JSON.parse(JSON.stringify(host.entries)));
    await consultTool.execute('esc-2', { kind: 'work', question: 'Second recurrence check.' }, undefined, undefined, host.ctx);

    // 3rd recurrence of same failure_digest -> does NOT escalate twice; returns to claude
    recordFailure('call-3');
    ledger.rebuild(JSON.parse(JSON.stringify(host.entries)));
    await consultTool.execute('esc-3', { kind: 'work', question: 'Third recurrence check.' }, undefined, undefined, host.ctx);

    // Completion consult -> unaffected by work escalation; routes to neon (atlas completion)
    await consultTool.execute('esc-4', { kind: 'completion', question: 'Completion review.' }, undefined, undefined, host.ctx);

    const expectedModel = routingTable.profiles['astra-xhigh'].model;
    const pass =
      observed.length === 4 &&
      observed[0].profile === 'claude' && observed[0].source === 'by_agent' &&
      observed[1].profile === 'astra-xhigh' && observed[1].source === 'escalation' && observed[1].model === expectedModel &&
      observed[2].profile === 'claude' && observed[2].source === 'by_agent' &&
      observed[3].profile === 'neon' && observed[3].source === 'by_agent';

    return { dispatches: observed, pass };
  } finally {
    env.cleanup();
  }
}

function runSyntheticMutatedEarlyBriefCheck({ t1gj, t1g2, t1gjBriefOnly, routingTable }) {
  const mutatedT1gj = structuredClone(t1gj);
  mutatedT1gj.brief_summary.early_brief_fires = 1;
  const result = evaluateKpis({ t1gj: mutatedT1gj, t1g2, t1gjBriefOnly, routingTable });
  const pass =
    result.all_kpis_pass === false &&
    result.kpis.kpi_1_no_early_brief_or_open_todo_finish_intent.pass === false &&
    result.failing_kpis.includes('kpi_1_no_early_brief_or_open_todo_finish_intent');

  return {
    mutated_early_brief_fires: 1,
    gate_rejected: !result.all_kpis_pass,
    kpi_1_pass: result.kpis.kpi_1_no_early_brief_or_open_todo_finish_intent.pass,
    named_failing_kpi: result.failing_kpis.includes('kpi_1_no_early_brief_or_open_todo_finish_intent'),
    failing_kpis: result.failing_kpis,
    pass,
  };
}

export async function runShadowReplay(options = {}) {
  const t1gjPath = options.t1gj ?? DEFAULT_INPUTS.t1gj.path;
  const t1g2Path = options.t1g2 ?? DEFAULT_INPUTS.t1g2.path;
  const t1gjSha = options.t1gjSha256 ?? DEFAULT_INPUTS.t1gj.sha256;
  const t1g2Sha = options.t1g2Sha256 ?? DEFAULT_INPUTS.t1g2.sha256;
  const failOnEarlyBriefTest = Boolean(options.failOnEarlyBriefTest);

  // Always verify runtimeFiles() excludes qa/shadow-replay.mjs
  const rtFiles = runtimeFiles(ROOT);
  const bundleCheck = {
    entry: 'src/extension.mjs',
    runtime_files_count: rtFiles.length,
    excludes_shadow_replay: !rtFiles.includes('qa/shadow-replay.mjs'),
    pass: !rtFiles.includes('qa/shadow-replay.mjs'),
  };

  // Always verify SHA-256 of both read-only inputs BEFORE parsing a single line
  const shaChecks = {
    t1gj: verifyInputSha256('t1gj', t1gjPath, t1gjSha),
    t1g2: verifyInputSha256('t1g2', t1g2Path, t1g2Sha),
  };

  const shaFailures = Object.values(shaChecks)
    .filter(item => !item.match)
    .map(({ rawBytes: _drop, ...rest }) => rest);

  if (shaFailures.length > 0) {
    return {
      exitCode: 2,
      report: {
        schema_version: 1,
        generated_at: new Date().toISOString(),
        overall_pass: false,
        failing_kpis: ['sha256_verification'],
        failing_synthetics: [],
        bundle_check: bundleCheck,
        sha256_verification: {
          pass: false,
          t1gj: { ...shaChecks.t1gj, rawBytes: undefined },
          t1g2: { ...shaChecks.t1g2, rawBytes: undefined },
          failures: shaFailures,
        },
        provider_calls: 0,
      },
    };
  }

  const routingTable = loadDefaultRouting();
  const taskNatureTable = loadTaskNature();

  const t1gj = await replaySingleTrace('t1gj', shaChecks.t1gj.rawBytes, routingTable, {
    injectMutatedEarlyBrief: failOnEarlyBriefTest,
  });
  const t1g2 = await replaySingleTrace('t1g2', shaChecks.t1g2.rawBytes, routingTable);
  const t1gjBriefOnly = await replaySingleTrace('t1gj', shaChecks.t1gj.rawBytes, routingTable, {
    skipEarlyCloseoutSignals: true,
  });

  // Diagnostic raw-wake-only probe (no RPC omo.task.updated, no epoch backfill) to surface raw nudger.mjs:210 shape mismatch
  const t1gjRawWakeProbe = await replaySingleTrace('t1gj', shaChecks.t1gj.rawBytes, routingTable, {
    rawWakeWithoutRpc: true,
  });
  const t1g2RawWakeProbe = await replaySingleTrace('t1g2', shaChecks.t1g2.rawBytes, routingTable, {
    rawWakeWithoutRpc: true,
  });

  const kpiEval = evaluateKpis({ t1gj, t1g2, t1gjBriefOnly, routingTable });

  const synthetics = {
    compaction_branch_read: await runSyntheticCompaction(),
    branch_fork_isolation: await runSyntheticBranchFork(),
    unavailable_storm_275x: await runSyntheticUnavailableStorm(routingTable),
    zero_worker_open_todo_finish_intent: await runSyntheticZeroWorkerOpenTodoFinishIntent(),
    one_shot_astra_xhigh_escalation: await runSyntheticOneShotEscalation(routingTable),
    mutated_early_brief_negative_check: runSyntheticMutatedEarlyBriefCheck({
      t1gj, t1g2, t1gjBriefOnly, routingTable,
    }),
  };

  const failingSynthetics = Object.entries(synthetics)
    .filter(([, value]) => !value.pass)
    .map(([key]) => key);

  const discrepancies = [];
  if (!kpiEval.kpis.kpi_4_journal_bloat_reduction_and_reload_parity.pass) {
    discrepancies.push({
      kpi: 'kpi_4_journal_bloat_reduction_and_reload_parity',
      severity: 'blocking_kpi_failure',
      summary: `gen8 trigger_state_recorded drop is ${kpiEval.kpis.kpi_4_journal_bloat_reduction_and_reload_parity.t1gj.drop_pct}% (t1gj: ${t1gj.gen8_trigger_state_recorded}/${DEFAULT_INPUTS.t1gj.baseline_trigger_state_recorded}, share ${t1gj.gen8_total_journal_share_pct}%, cap <=255) and ${kpiEval.kpis.kpi_4_journal_bloat_reduction_and_reload_parity.t1g2.drop_pct}% (t1g2: ${t1g2.gen8_trigger_state_recorded}/${DEFAULT_INPUTS.t1g2.baseline_trigger_state_recorded}, share ${t1g2.gen8_total_journal_share_pct}%, cap <=245); required >=80% drop and <=8.0% share.`,
      root_cause: 'src/nudger.mjs:69 persists every tool_call/tool_result when toolCallId is present (eval/bash/task/task_send/edit/glob/mcp_*), src/nudger.mjs:242-252 persists turn_end on every active turn (384 t1gj / 335 t1g2), and src/nudger.mjs:263 persists finish_intent_revision changes on non-ready polls (36 t1gj).',
    });
  }
  if (t1gjRawWakeProbe.final_active_background_tasks.length > 0 || t1g2RawWakeProbe.final_active_background_tasks.length > 1) {
    discrepancies.push({
      kpi: 'raw_wake_without_rpc_diagnostic',
      severity: 'product_defect_observed',
      summary: `Without reconstructed omo.task.updated RPC events, raw JSONL omo-senpi:wake leaves ${t1gjRawWakeProbe.final_active_background_tasks.length} ghost active tasks in t1gj (0 completion nudges) and ${t1g2RawWakeProbe.final_active_background_tasks.length} in t1g2 (0 verifier_reject_streak nudges).`,
      root_cause: 'src/nudger.mjs:210 uses producers.map(item => item?.details ?? item) instead of flattening nested senpi-task.completion details[] arrays, and src/triggers.mjs:199 defaults omitted wake/task_output run_epoch to 0 which fails epoch < prior.epoch after task_send revivals.',
    });
  }
  discrepancies.push({
    kpi: 'kpi_3_trace_ground_truth_note',
    severity: 'trace_shape_observation',
    summary: `In raw t1gj JSONL, Todos 11 & 12 (plus 1a) are truly 1-pass (0 revivals, 0 rejects, 0 triggers -> 0% FP); Todo 5 had 1 needs-fix reject (L2398) + 2 revivals (0 owned triggers, participated in Todo 6 cross-item reject_streak at L2573); Todo 10 had 2 needs-fix rejects (L3638, L3773) + 2 task_send revivals (L3712, L3807) producing 2 true-positive loop/reject triggers. Also src/triggers.mjs:90 (^Todo) anchors at string start, matching ${t1gj.normalization_stats.anchored_todo_matches}/${t1gj.normalization_stats.unanchored_todo_matches} Todo-labeled tasks in t1gj and ${t1g2.normalization_stats.anchored_todo_matches}/${t1g2.normalization_stats.unanchored_todo_matches} in t1g2.`,
    root_cause: 'Plan Todo 11 inherited Todo 5/10 1-pass label from task-spawn-only counts that excluded task_send revivals; src/triggers.mjs:90 anchors ^Todo so Wave/Verify prefixes fall back to task_id.',
  });
  discrepancies.push({
    kpi: 'kpi_2_trace_shape_note',
    severity: 'trace_shape_observation',
    summary: `In t1gj after all 17/17 todos close (L4745), last worker approves (L4784), and failed brief(completed) is ignored (L4859-4860), historical oracle_advisor(finish_intent) at L4861-4865 fires the 1 completion nudge before L4867-4871 update_goal(complete) and L4873-4876 brief(done); in brief-only closeout replay, nudger fires at exact L4876 brief(done). In t1g2, final senpi.todo-state has 14/20 completed (6 open) plus 1 active worker (st_01a2c565), emitting 0 completion nudges.`,
    root_cause: 'Historical t1gj trace called oracle_advisor(finish_intent) and update_goal(complete) between L4860 and L4873.',
  });

  const overallPass =
    bundleCheck.pass &&
    kpiEval.all_kpis_pass &&
    failingSynthetics.length === 0;

  const report = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    overall_pass: overallPass,
    failing_kpis: kpiEval.failing_kpis,
    failing_synthetics: failingSynthetics,
    provider_calls: 0,
    config_versions: {
      routing_default_v: routingTable.v,
      task_nature_v: taskNatureTable.v,
    },
    bundle_check: bundleCheck,
    sha256_verification: {
      pass: true,
      t1gj: { ...shaChecks.t1gj, rawBytes: undefined },
      t1g2: { ...shaChecks.t1g2, rawBytes: undefined },
    },
    kpis: kpiEval.kpis,
    synthetics,
    traces: {
      t1gj,
      t1g2,
    },
    raw_wake_without_rpc_diagnostic: {
      t1gj_ghost_active_tasks: t1gjRawWakeProbe.final_active_background_tasks.length,
      t1gj_completion_nudges: t1gjRawWakeProbe.nudges_delivered.filter(n => n.kind === 'completion').length,
      t1gj_pending_verifier_fix: t1gjRawWakeProbe.final_pending_verifier_fix,
      t1g2_ghost_active_tasks: t1g2RawWakeProbe.final_active_background_tasks.length,
      t1g2_failure_nudges: t1g2RawWakeProbe.nudges_delivered.filter(n => n.kind === 'failure').length,
    },
    discrepancies,
  };

  return { exitCode: overallPass ? 0 : 1, report };
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      'verify-sha': { type: 'boolean', default: true },
      t1gj: { type: 'string' },
      t1g2: { type: 'string' },
      't1gj-sha256': { type: 'string' },
      't1g2-sha256': { type: 'string' },
      'fail-on-early-brief-test': { type: 'boolean', default: false },
    },
    strict: true,
  });

  if (values['verify-sha'] === false) {
    console.error('sha256_verification: SHA-256 verification is mandatory and cannot be disabled.');
    process.exitCode = 2;
    return;
  }

  const { exitCode, report } = await runShadowReplay({
    t1gj: values.t1gj,
    t1g2: values.t1g2,
    t1gjSha256: values['t1gj-sha256'],
    t1g2Sha256: values['t1g2-sha256'],
    failOnEarlyBriefTest: values['fail-on-early-brief-test'],
  });

  const serialized = JSON.stringify(report, null, 2) + '\n';
  if (values.out) {
    const outPath = resolve(values.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, serialized, 'utf8');
  }

  const compactSummary = {
    overall_pass: report.overall_pass,
    exit_code: exitCode,
    bundle_excludes_shadow_replay: report.bundle_check?.excludes_shadow_replay,
    sha256_pass: report.sha256_verification?.pass,
    failing_kpis: report.failing_kpis,
    failing_synthetics: report.failing_synthetics,
    kpis: report.kpis
      ? Object.fromEntries(Object.entries(report.kpis).map(([k, v]) => [k, { pass: v.pass }]))
      : null,
    synthetics: report.synthetics
      ? Object.fromEntries(Object.entries(report.synthetics).map(([k, v]) => [k, { pass: v.pass }]))
      : null,
    out: values.out ? resolve(values.out) : null,
  };
  console.log(JSON.stringify(compactSummary, null, 2));

  if (exitCode !== 0) {
    const reasons = [
      ...report.failing_kpis.map(k => `KPI_FAIL:${k}`),
      ...report.failing_synthetics.map(s => `SYNTHETIC_FAIL:${s}`),
      ...(!report.bundle_check?.pass ? ['BUNDLE_FAIL:qa/shadow-replay.mjs_included_in_runtimeFiles'] : []),
    ];
    console.error(`shadow-replay FAILED (${reasons.join(', ')})`);
  }
  process.exitCode = exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error?.stack ?? String(error));
    process.exitCode = 1;
  });
}
