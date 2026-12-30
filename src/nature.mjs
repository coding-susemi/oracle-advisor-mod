// Task-nature reader (J11 / Gen8): observes lead `task` calls (including inside
// `eval` / `workflow`, excluding `oracle_consult` descendants), reconciles `eval`
// `nestedCalls`/`details.toolCalls` with deduplication, persists compact nature
// changes via `oracle-advisor-nature`, and restores across reloads.

import { createHash } from 'node:crypto';
import { classifyNature, loadTaskNature } from './seams.mjs';

export const RING_SIZE = 64;
export const NATURE_ENTRY_TYPE = 'oracle-advisor-nature';

const CHILD_PATH = /(?:^|\/)senpi-task\/children(?:\/|$)/;
const NATURE_KEY_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const TRACK_CAP = 512;

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmptyString = v => typeof v === 'string' && v.length > 0 ? v : null;
const trimOldest = (collection, limit = TRACK_CAP) => {
  while (collection.size >= limit) collection.delete(collection.keys().next().value);
};

function isChildSessionFile(ctx) {
  try {
    const file = ctx?.sessionManager?.getSessionFile?.();
    if (file === undefined) return false;
    const normalized = String(file).replace(/\\/g, '/');
    return CHILD_PATH.test(process.platform === 'win32' ? normalized.toLowerCase() : normalized);
  } catch { // no-excuse-ok: catch
    return true;
  }
}

const isLead = (pi, ctx) => pi?.sessionKind === 'interactive' && !isChildSessionFile(ctx);

function sessionIdOf(ctx, fallback) {
  try { return ctx?.sessionManager?.getSessionId?.() ?? fallback ?? 'default'; }
  catch { return fallback ?? 'default'; } // no-excuse-ok: catch
}

const sessions = new Map();
const createState = () => ({
  records: [], counter: 0, sessionStart: 0, lastInput: 0, jobOpen: null, maxEvictedAt: 0,
  lastPersistedSeq: 0, evictionPersistedForJob: false, hasGapSinceJobOpen: false, branchLineage: null,
  ancestry: new Map(), oracleIds: new Set(), seenCallIds: new Set(), seenCallKeys: new Set(), childOrdinals: new Map(),
});

function stateFor(sessionId) {
  let state = sessions.get(sessionId);
  if (!state) { state = createState(); sessions.set(sessionId, state); }
  return state;
}

// Host batch shape: an item without its own `category` property inherits the call's.
function withInheritedCategory(input) {
  if (!isPlainObject(input) || !Array.isArray(input.tasks)) return input;
  const inherited = Object.getOwnPropertyDescriptor(input, 'category')?.value;
  if (typeof inherited !== 'string') return input;
  return {
    ...input,
    tasks: input.tasks.map(item => (item && typeof item === 'object' &&
      Object.getOwnPropertyDescriptor(item, 'category') === undefined) ? { ...item, category: inherited } : item),
  };
}

function hasClassifiableItem(input) {
  const items = Array.isArray(input?.tasks) ? input.tasks : [input];
  return items.some(item => item && typeof item === 'object' && (
    typeof item.category === 'string' ||
    (typeof input?.category === 'string' && Object.getOwnPropertyDescriptor(item, 'category') === undefined)
  ));
}

function canonicalJson(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') {
    return (typeof value === 'bigint' ? JSON.stringify(value.toString()) : JSON.stringify(value)) ?? 'null';
  }
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item, seen)).join(',')}]`;
    return `{${Object.keys(value).sort()
      .filter(k => value[k] !== undefined && typeof value[k] !== 'function' && typeof value[k] !== 'symbol')
      .map(k => `${JSON.stringify(k)}:${canonicalJson(value[k], seen)}`).join(',')}}`;
  } finally { seen.delete(value); }
}

function dedupTupleKey(parentId, ordinal, effective) {
  if (parentId === null || ordinal === null) return null;
  return `${parentId}\0${ordinal}\0${createHash('sha256').update(canonicalJson(effective)).digest('hex')}`;
}

function nextOrdinal(map, parentId) {
  const ordinal = map.get(parentId) ?? 0;
  if (!map.has(parentId)) trimOldest(map);
  map.set(parentId, ordinal + 1);
  return ordinal;
}

function hasOraclePrefix(oracleIds, id) {
  if (oracleIds.has(id)) return true;
  for (let slash = id.lastIndexOf('/'); slash > 0; slash = id.lastIndexOf('/', slash - 1)) {
    if (oracleIds.has(id.slice(0, slash))) return true;
  }
  return false;
}

const isOracleDescendant = (state, callId, parentId) =>
  (callId !== null && hasOraclePrefix(state.oracleIds, callId)) ||
  (parentId !== null && hasOraclePrefix(state.oracleIds, parentId));

function trackCall(state, call, forcedOracleDescendant = false) {
  const { toolName, callId, parentId } = call;
  const oracleDescendant = forcedOracleDescendant || toolName === 'oracle_consult' || isOracleDescendant(state, callId, parentId);
  if (callId !== null) {
    if (!state.ancestry.has(callId)) trimOldest(state.ancestry);
    state.ancestry.set(callId, { toolName, oracleDescendant });
    if (oracleDescendant && !state.oracleIds.has(callId)) {
      trimOldest(state.oracleIds);
      state.oracleIds.add(callId);
    }
  }
  return oracleDescendant;
}

function isOracleDescendantWithLocal(state, localOracleIds, localParents, callId, parentId) {
  const visited = new Set();
  for (let cur of [callId, parentId]) {
    while (cur !== null && !visited.has(cur)) {
      visited.add(cur);
      if (hasOraclePrefix(state.oracleIds, cur) || hasOraclePrefix(localOracleIds, cur)) return true;
      cur = localParents.get(cur) ?? null;
    }
  }
  return false;
}

function parseNestedEntry(entry, evalCallId) {
  if (!isPlainObject(entry)) return null;
  const toolName = nonEmptyString(entry.name) ?? nonEmptyString(entry.toolName);
  if (toolName === null) return null;
  const callId = nonEmptyString(entry.id) ?? nonEmptyString(entry.toolCallId);
  const parentId = nonEmptyString(entry.parentToolCallId) ?? evalCallId;
  const input = entry.arguments ?? entry.input ?? entry.args;
  if (toolName === 'task' && !isPlainObject(input)) return null;
  return { toolName, callId, parentId, input };
}

function pushRecord(state, nature, at) {
  state.records.push({ nature, at });
  if (state.records.length > RING_SIZE) {
    const removed = state.records.shift();
    if (removed.at > state.maxEvictedAt) state.maxEvictedAt = removed.at;
  }
}

function query(sessionId, kind, horizons = {}) {
  const state = sessions.get(sessionId);
  if (!state) return 'neutral';
  const sessionStart = horizons.sessionStart ?? state.sessionStart;
  const lastInput = horizons.lastInput ?? state.lastInput;
  const jobOpen = horizons.jobOpen ?? state.jobOpen;
  if (kind === 'completion') {
    if (jobOpen === null || jobOpen === undefined || state.maxEvictedAt > jobOpen || state.hasGapSinceJobOpen) return 'neutral';
    const since = state.records.filter(record => record.at > jobOpen);
    if (since.length === 0) return 'neutral';
    const values = new Set(since.map(record => record.nature));
    return values.size === 1 && !values.has('neutral') ? since[0].nature : 'neutral';
  }
  const latest = Math.max(sessionStart, lastInput, jobOpen ?? 0);
  const fresh = state.records.filter(record => record.at > latest);
  return fresh.length === 0 ? 'neutral' : fresh[fresh.length - 1].nature;
}

function persistNature(pi, runtime, record) {
  if (typeof pi?.appendEntry !== 'function') return;
  const job = runtime?.ledger?.jobFacts ?? runtime?.ledger?.state?.job ?? null;
  const active = job && job.status !== 'closed';
  pi.appendEntry(NATURE_ENTRY_TYPE, {
    v: 1, nature: record.nature, sequence: record.sequence,
    job_id: active ? nonEmptyString(job.job_id) : null,
    job_epoch: active && Number.isSafeInteger(job.job_epoch) && job.job_epoch >= 1 ? job.job_epoch : null,
  });
}

function extractNestedCalls(event) {
  if (Array.isArray(event?.nestedCalls?.calls)) return event.nestedCalls.calls;
  if (Array.isArray(event?.details?.nestedCalls?.calls)) return event.details.nestedCalls.calls;
  return Array.isArray(event?.details?.toolCalls) ? event.details.toolCalls : null;
}

const isValidPersistedNature = data =>
  isPlainObject(data) && data.v === 1 &&
  typeof data.nature === 'string' && NATURE_KEY_RE.test(data.nature) &&
  Number.isSafeInteger(data.sequence) && data.sequence >= 1 &&
  (data.job_id === null || nonEmptyString(data.job_id) !== null) &&
  (data.job_epoch === null || (Number.isSafeInteger(data.job_epoch) && data.job_epoch >= 1));

const entrySignature = entry => createHash('sha256').update(canonicalJson(entry)).digest('hex');

function isSameBranchPrefix(prevLineage, nextLineage) {
  if (!Array.isArray(prevLineage) || !Array.isArray(nextLineage)) return false;
  if (prevLineage.length > nextLineage.length) return false;
  for (let i = 0; i < prevLineage.length; i += 1) {
    if (prevLineage[i] !== nextLineage[i]) return false;
  }
  return true;
}

const jobKeyOf = (jobId, jobEpoch) => {
  const id = nonEmptyString(jobId);
  if (id === null) return null;
  const epoch = Number.isSafeInteger(jobEpoch) && jobEpoch >= 1 ? jobEpoch : '';
  return `${id}:${epoch}`;
};

export function restore(branch, ctx, options = {}) {
  if (isChildSessionFile(ctx)) return undefined;
  const sessionId = typeof ctx === 'string' ? ctx : sessionIdOf(ctx);
  const prev = sessions.get(sessionId);
  if (!Array.isArray(branch)) return stateFor(sessionId);
  const opts = isPlainObject(options) ? options : {};
  const next = createState();
  const nextLineage = [];
  let activeJobKey = null;
  let lastJobKey = null;
  let lastPersistedSeq = 0;
  let seqOffset = 0;
  let firstAfterZeroJobOpen = false;
  for (const entry of branch) {
    nextLineage.push(entrySignature(entry));
    if (!isPlainObject(entry)) continue;
    if (entry.type === 'message' && isPlainObject(entry.message) && entry.message.role === 'user') {
      next.lastInput = next.counter;
    } else if (entry.type === 'custom' && entry.customType === 'oracle-advisor' &&
        isPlainObject(entry.data) && entry.data.type === 'job_opened' && nonEmptyString(entry.data.job_id) !== null) {
      next.jobOpen = next.counter;
      next.evictionPersistedForJob = false;
      next.hasGapSinceJobOpen = false;
      firstAfterZeroJobOpen = next.counter === 0;
      const openedKey = jobKeyOf(entry.data.job_id, entry.data.job_epoch);
      if (openedKey !== activeJobKey) activeJobKey = openedKey;
    } else if (entry.type === 'custom' && entry.customType === NATURE_ENTRY_TYPE && isValidPersistedNature(entry.data)) {
      const entryJobKey = jobKeyOf(entry.data.job_id, entry.data.job_epoch);
      if (entryJobKey !== null && entryJobKey === activeJobKey && entryJobKey !== lastJobKey) {
        lastJobKey = entryJobKey;
        lastPersistedSeq = 0;
        seqOffset = entry.data.sequence <= next.counter ? next.counter : 0;
      }
      if (entry.data.sequence <= lastPersistedSeq) continue;
      lastPersistedSeq = entry.data.sequence;
      const at = seqOffset + entry.data.sequence;
      if (firstAfterZeroJobOpen) {
        firstAfterZeroJobOpen = false;
        if (at > 1) next.hasGapSinceJobOpen = true;
      }
      if (at > next.counter) next.counter = at;
      const evicted = next.counter > RING_SIZE ? next.counter - RING_SIZE : 0;
      if (evicted > next.maxEvictedAt) next.maxEvictedAt = evicted;
      while (next.records.length > 0 && next.records[0].at <= next.maxEvictedAt) next.records.shift();
      pushRecord(next, entry.data.nature, at);
      next.lastPersistedSeq = at;
      if (next.jobOpen !== null && next.maxEvictedAt > next.jobOpen) next.evictionPersistedForJob = true;
    }
  }
  next.branchLineage = nextLineage;
  const canPreserve = !opts.branchSwitch && prev && prev.sessionStart > 0 && prev.sessionStart <= next.counter && (
    opts.preserveSessionStart === true ||
    prev.branchLineage === null ||
    isSameBranchPrefix(prev.branchLineage, nextLineage)
  );
  if (canPreserve) next.sessionStart = prev.sessionStart;
  sessions.set(sessionId, next);
  return next;
}

export const noteJobOpen = sessionId => {
  const state = stateFor(sessionId);
  state.jobOpen = state.counter;
  state.evictionPersistedForJob = false;
  state.hasGapSinceJobOpen = false;
};
export const getNature = (sessionId, kind, horizons) => query(sessionId, kind, horizons);

export function registerNature(pi, runtime) {
  let table;
  try { table = loadTaskNature(); }
  catch { table = undefined; } // no-excuse-ok: catch

  function observeTask(sessionId, call) {
    if (!isPlainObject(call.input)) return;
    const effective = withInheritedCategory(call.input);
    if (!hasClassifiableItem(effective)) return;
    const state = stateFor(sessionId);
    const tupleKey = dedupTupleKey(call.parentId, call.ordinal, effective);
    const seenById = call.callId !== null && state.seenCallIds.has(call.callId);
    const seenByTuple = tupleKey !== null && state.seenCallKeys.has(tupleKey);
    if (call.callId !== null && !seenById) { trimOldest(state.seenCallIds); state.seenCallIds.add(call.callId); }
    if (tupleKey !== null && !seenByTuple) { trimOldest(state.seenCallKeys); state.seenCallKeys.add(tupleKey); }
    if (seenById || seenByTuple) return;
    const nature = classifyNature(effective, table);
    const latestHorizon = Math.max(state.sessionStart, state.lastInput, state.jobOpen ?? 0);
    const lastRecord = state.records.length > 0 ? state.records[state.records.length - 1] : null;
    const prevNature = (lastRecord !== null && lastRecord.at > latestHorizon) ? lastRecord.nature : null;
    state.counter += 1;
    pushRecord(state, nature, state.counter);
    const crossedJobEviction = state.jobOpen !== null && state.maxEvictedAt > state.jobOpen && !state.evictionPersistedForJob;
    const crossedRingSpan = state.lastPersistedSeq > 0 && (state.counter - state.lastPersistedSeq) >= RING_SIZE;
    if (nature !== prevNature || crossedJobEviction || crossedRingSpan) {
      state.lastPersistedSeq = state.counter;
      if (crossedJobEviction) state.evictionPersistedForJob = true;
      persistNature(pi, runtime, { nature, sequence: state.counter });
    }
  }

  pi.on('tool_call', (event, ctx) => {
    if (!isLead(pi, ctx)) return;
    const sessionId = sessionIdOf(ctx);
    const state = stateFor(sessionId);
    const call = {
      toolName: nonEmptyString(event?.toolName),
      callId: nonEmptyString(event?.toolCallId),
      parentId: nonEmptyString(event?.parentToolCallId),
    };
    if (call.toolName === 'task' && !isPlainObject(event?.input)) return;
    if (trackCall(state, call) || call.toolName !== 'task') return;
    const ordinal = call.parentId !== null ? nextOrdinal(state.childOrdinals, call.parentId) : null;
    observeTask(sessionId, { callId: call.callId, parentId: call.parentId, ordinal, input: event?.input });
  });

  pi.on('tool_result', (event, ctx) => {
    if (!isLead(pi, ctx)) return;
    const sessionId = sessionIdOf(ctx);
    const state = stateFor(sessionId);
    const evalCallId = nonEmptyString(event?.toolCallId);
    const evalParentId = nonEmptyString(event?.parentToolCallId);
    const toolName = nonEmptyString(event?.toolName) ??
      (evalCallId !== null ? state.ancestry.get(evalCallId)?.toolName ?? null : null);
    if (toolName !== 'eval' || isOracleDescendant(state, evalCallId, evalParentId)) return;
    const calls = extractNestedCalls(event);
    if (!calls) return;
    const parsed = [];
    const localParents = new Map();
    const localOracleIds = new Set();
    for (const entry of calls) {
      const call = parseNestedEntry(entry, evalCallId);
      if (!call) continue;
      parsed.push(call);
      if (call.callId !== null && call.parentId !== null) localParents.set(call.callId, call.parentId);
      if (call.toolName === 'oracle_consult' && call.callId !== null) localOracleIds.add(call.callId);
    }
    const resultOrdinals = new Map();
    for (const call of parsed) {
      const oracleDescendant = call.toolName === 'oracle_consult' ||
        isOracleDescendantWithLocal(state, localOracleIds, localParents, call.callId, call.parentId);
      if (trackCall(state, call, oracleDescendant) || call.toolName !== 'task') continue;
      const ordinal = call.parentId !== null ? nextOrdinal(resultOrdinals, call.parentId) : null;
      observeTask(sessionId, { callId: call.callId, parentId: call.parentId, ordinal, input: call.input });
    }
  });

  pi.on('input', (event, ctx) => {
    if (!isLead(pi, ctx) || event?.source === 'extension') return;
    stateFor(sessionIdOf(ctx)).lastInput = stateFor(sessionIdOf(ctx)).counter;
  });

  const noteSessionStart = (_event, ctx) => {
    if (!isLead(pi, ctx)) return;
    stateFor(sessionIdOf(ctx)).sessionStart = stateFor(sessionIdOf(ctx)).counter;
  };
  const restoreSession = (branch, ctx, options) => isLead(pi, ctx) ? restore(branch, ctx, options) : undefined;
  const nature = { forConsult: query, noteJobOpen, getState: stateFor, noteSessionStart, restore: restoreSession };
  if (runtime && typeof runtime === 'object') runtime.nature = nature;
  return nature;
}
