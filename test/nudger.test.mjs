import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePi } from './helpers/fake-pi.mjs';
import { createLedger, replayLedger } from '../src/ledger.mjs';
import { registerNudger } from '../src/nudger.mjs';

function fixture({ active = true, session = 'lead', entries } = {}) {
  const fake = createFakePi({ entries });
  fake.pi.events = new EventEmitter();
  const directory = mkdtempSync(join(tmpdir(), 'oracle-nudger-test-'));
  const ledger = createLedger(fake.pi);
  const runtime = {
    ledger, transport: { running: false }, getSessionStatus: () => session,
    registerTool: tool => fake.pi.registerTool(tool),
  };
  registerNudger(fake.pi, runtime, { agentDir: () => directory });
  if (entries) ledger.rebuild(fake.entries);
  if (active && !ledger.jobFacts) ledger.append({ type: 'job_opened', job_id: 'J1' });
  let next = 0;
  const call = async (toolName = 'bash', input = { command: 'check' }, extra = {}) => {
    const event = { type: 'tool_call', toolName, toolCallId: `call-${++next}`, input, ...extra };
    await fake.emit('tool_call', event);
    return event;
  };
  const result = async (event, extra = {}) => {
    const input = { ...event, type: 'tool_result', content: [{ type: 'text', text: 'native output' }],
      details: { native: true }, structuredContent: { exit_code: 1 }, isError: true, ...extra };
    const patches = await fake.emit('tool_result', input);
    return { event: input, patch: patches.find(Boolean) };
  };
  const fail = async input => result(await call('bash', input));
  const turn = () => fake.emit('turn_end', { type: 'turn_end', toolResults: [{}] });
  const finish = () => fake.tools.get('oracle_advisor').execute(
    `finish-${++next}`, { action: 'finish_intent' }, undefined, undefined, fake.ctx);
  return { ...fake, ledger, runtime, call, result, fail, turn, finish,
    close: () => rmSync(directory, { recursive: true, force: true }) };
}

test('second serial failure preserves content, structuredContent and details identities', async () => {
  const f = fixture();
  try {
    await f.fail();
    const { event, patch } = await f.fail();
    assert.equal(patch.content.length, 2);
    assert.equal(patch.content[0], event.content[0]);
    assert.equal(patch.structuredContent, event.structuredContent);
    assert.equal(patch.details, event.details);
    const nudge = f.ledger.state.job.nudges[0];
    assert.deepEqual(nudge.tool_call_ids, ['call-1', 'call-2']);
    assert.equal(nudge.error_class, 'exit:1');
    await f.result(event);
    assert.equal((await f.fail()).patch, undefined);
    assert.equal(f.ledger.state.job.counters.nudges, 1);
    assert.deepEqual(replayLedger(f.entries), f.ledger.state);
    assert.equal(f.calls.sendMessage.length, 0);
  } finally { f.close(); }
});

test('two completed tool-bearing turns separate failure notices; completion bypasses cooldown', async () => {
  const f = fixture();
  try {
    await f.fail(); await f.turn();
    assert.ok((await f.fail()).patch);
    await f.turn();
    await f.fail({ command: 'other' });
    assert.equal((await f.fail({ command: 'other' })).patch, undefined);
    const completion = await f.finish();
    assert.equal(completion.details.status, 'nudge');
    await f.turn();
    await f.fail({ command: 'third' });
    assert.ok((await f.fail({ command: 'third' })).patch);
    await f.turn(); await f.turn();
    await f.fail({ command: 'fourth' });
    assert.equal((await f.fail({ command: 'fourth' })).patch, undefined);
    assert.equal((await f.finish()).details.status, 'no_nudge');
    assert.equal(f.ledger.state.job.counters.nudges, 3);
    assert.equal(f.ledger.state.job.counters.failure_nudges, 2);
  } finally { f.close(); }
});

test('empty turns do not advance failure cooldown', async () => {
  const f = fixture();
  try {
    await f.fail(); await f.fail(); await f.turn();
    await f.emit('turn_end', { toolResults: [] });
    await f.emit('turn_end', { toolResults: [] });
    await f.fail({ command: 'other' });
    assert.equal((await f.fail({ command: 'other' })).patch, undefined);
  } finally { f.close(); }
});

test('brief result uses the completion notice once and preserves other result fields', async () => {
  const f = fixture();
  try {
    const { event, patch } = await f.result(await f.call('brief', { status: 'done' }),
      { isError: false, structuredContent: { exit_code: 0 } });
    assert.equal(patch.content.length, 2);
    assert.equal(patch.details, event.details);
    assert.equal(patch.structuredContent, event.structuredContent);
    assert.equal((await f.finish()).details.status, 'no_nudge');
    assert.equal(f.ledger.state.job.nudges[0].kind, 'completion');
  } finally { f.close(); }
});

test('completion coverage is revision-specific and invalid advice does not cover it', async () => {
  const f = fixture();
  try {
    f.ledger.append({ type: 'consult_reserved', request_id: 'c1', kind: 'completion', progress_revision: 0 });
    f.ledger.append({ type: 'consult_finished', request_id: 'c1', kind: 'completion',
      status: 'answered', verdict: 'CONTINUE', progress_revision: 0 });
    assert.equal((await f.finish()).details.status, 'already_checked');
    assert.equal(f.ledger.state.job.counters.nudges, 0);
    await f.result(await f.call('edit', {}), { isError: false, structuredContent: undefined });
    assert.equal(f.ledger.state.job.progress_revision, 1);
    assert.equal((await f.finish()).details.status, 'nudge');
  } finally { f.close(); }
  const invalid = fixture();
  try {
    invalid.ledger.append({ type: 'consult_finished', request_id: 'bad', kind: 'completion',
      status: 'invalid', progress_revision: 0 });
    assert.equal((await invalid.finish()).details.status, 'nudge');
  } finally { invalid.close(); }
});

test('inactive, paused, child, pending and exhausted jobs never nudge', async () => {
  for (const variant of ['inactive', 'paused', 'child', 'pending', 'reserved', 'exhausted']) {
    const f = fixture({ active: variant !== 'inactive', session: variant === 'child' ? 'child' : 'lead' });
    try {
      if (variant === 'paused') f.ledger.append({ type: 'job_paused' });
      if (variant === 'pending') f.runtime.transport.running = true;
      if (variant === 'reserved') f.ledger.append({ type: 'consult_reserved', request_id: 'c', kind: 'work' });
      if (variant === 'exhausted') for (let n = 0; n < 4; n++) {
        f.ledger.append({ type: 'consult_reserved', request_id: `c${n}`, kind: n === 3 ? 'completion' : 'work' });
        f.ledger.append({ type: 'consult_finished', request_id: `c${n}`, status: 'unavailable' });
      }
      await f.fail();
      assert.equal((await f.fail()).patch, undefined, variant);
      const statuses = { pending: 'backoff', reserved: 'backoff', exhausted: 'no_budget' };
      assert.equal((await f.finish()).details.status, statuses[variant] ?? 'no_nudge', variant);
      assert.equal(f.ledger.state.job?.counters.nudges ?? 0, 0, variant);
    } finally { f.close(); }
  }
});

test('consult descendants cannot cause failures, progress or completion notices', async () => {
  const f = fixture();
  try {
    const consult = await f.call('oracle_consult', { kind: 'work' });
    for (const tool of ['bash', 'bash', 'edit', 'brief']) {
      await f.result(await f.call(tool, {}, { parentToolCallId: consult.toolCallId }));
    }
    assert.equal(f.ledger.state.job.progress_revision, 0);
    assert.equal(f.ledger.state.job.counters.nudges, 0);
  } finally { f.close(); }
});

test('accepted dispositions advance progress and prompt patch composes only for active leads', async () => {
  const f = fixture();
  try {
    const [patch] = await f.emit('before_agent_start', { systemPrompt: 'Existing extension rule.' });
    assert.ok(patch.systemPrompt.startsWith('Existing extension rule.'));
    assert.ok(patch.systemPrompt.includes('Consult the oracle with oracle_consult when stuck'));
    f.ledger.append({ type: 'stop_opened', stop_id: 's' });
    f.ledger.append({ type: 'stop_disposition', stop_id: 'unknown', decision: 'proceed' });
    assert.equal(f.ledger.state.job.progress_revision, 0);
    f.ledger.append({ type: 'stop_disposition', stop_id: 's', decision: 'redirect' });
    assert.equal(f.ledger.state.job.progress_revision, 1);
    f.ledger.append({ type: 'job_paused' });
    assert.deepEqual(await f.emit('before_agent_start', { systemPrompt: 'Original' }), [undefined]);
  } finally { f.close(); }
});

const success = details => ({ isError: false, structuredContent: undefined, details });
const rows = (f, type) => f.entries.filter(e => e.data.type === type);
const rpc = (f, ...tasks) => f.pi.events.emit('senpi:extension-rpc-event',
  { name: 'omo.task.updated', data: { parent_session_id: 'fake-session', tasks } });
const verify = verdict => ({ AdversarialVerify: { verdict } });
const todo = status => ({ phases: [{ name: 'Final Verification Wave', tasks: [{ status }] }] });

test('opening after rebuild preserves outstanding branch work through checkpoints and cold handoff', async t => {
  const f = fixture({ entries: [{ type: 'custom', customType: 'senpi.todo-state', data: todo('pending') }] });
  t.after(f.close);
  assert.equal(f.ledger.triggerState.todo_progress.open, 1);
  await f.fail();
  await f.emit('agent_end');
  const cold = fixture({ entries: JSON.parse(JSON.stringify(f.entries)) });
  t.after(cold.close);
  assert.equal((await cold.finish()).details.status, 'milestone_armed');
  assert.equal(rows(cold, 'nudge_recorded').length, 0);
  await cold.result(await cold.call('todo'), success(todo('completed')));
  assert.equal((await cold.finish()).details.status, 'nudge');
});

for (const source of ['repeated_failure', 'verifier_reject_streak']) for (const cold of [false, true]) {
  test(`${source} recovers exactly once after a failed nudge write (${cold ? 'cold' : 'live'})`, async t => {
    const f = fixture();
    t.after(f.close);
    const task = id => ({ task_id: id, status: 'completed', run_epoch: 1, final_response: verify('reject') });
    const bash = source === 'repeated_failure';
    if (bash) await f.fail();
    else rpc(f, task('first'));
    const call = bash && await f.call();
    const deliver = async target => bash ? (await target.result(call)).patch :
      rpc(target, task('second'));
    const append = f.pi.appendEntry;
    f.pi.appendEntry = (type, data) => {
      if (data.type === 'nudge_recorded') throw new Error('receipt unavailable');
      append(type, data);
    };
    await assert.rejects(deliver(f), /receipt unavailable/);
    assert.equal(f.ledger.jobFacts.counters.nudges, 0);
    f.pi.appendEntry = append;
    const target = cold ? fixture({ entries: JSON.parse(JSON.stringify(f.entries)) }) : f;
    if (cold) t.after(target.close);
    if (!bash) {
      rpc(target, task('first'), { ...task('second'), final_response: undefined });
      assert.equal(target.ledger.jobFacts.counters.nudges, 0, 'only the triggering rejection may recover the notice');
    }
    const first = await deliver(target);
    const duplicate = await deliver(target);
    assert.deepEqual(target.ledger.jobFacts.nudges.map(n => n.source), [source]);
    if (bash) {
      assert.ok(first);
      assert.equal(duplicate, undefined);
    } else assert.equal(target.calls.sendMessage.length, 1);
    assert.deepEqual(replayLedger(target.entries), target.ledger.state);
  });
}

test('malformed task output and invalid epochs across RPC, wake and output do not signal', async t => {
  const f = fixture();
  t.after(f.close);
  const revision = f.ledger.triggerRevision;
  for (const part of [null, 1, 'reject', { text: verify('reject') }]) {
    await f.result(await f.call('task_output', { task_id: 'bad' }), { ...success({ snapshot: {} }), content: [part] });
  }
  const tasks = ['a', 'b'].map(task_id => ({ task_id, status: 'completed', run_epoch: -1, final_response: verify('reject') }));
  rpc(f, ...tasks);
  await f.emit('message_end', { message: { customType: 'omo-senpi:wake', details: { producerDetails: tasks } } });
  for (const snapshot of tasks) await f.result(await f.call('task_output'), success({ snapshot }));
  assert.equal(f.ledger.triggerRevision, revision);
  assert.equal(f.ledger.triggerState.pending_verifier_fix, false);
  assert.equal(f.ledger.jobFacts.counters.nudges, 0);
});

test('200 observational calls neither journal individual tools nor change trigger revision', async t => {
  const f = fixture();
  t.after(f.close);
  const revision = f.ledger.triggerRevision;
  for (let i = 0; i < 200; i++) {
    const name = ['read', 'grep', 'brief', 'ls', 'task_output'][i % 5];
    await f.result(await f.call(name, { status: 'in_progress' }),
      success({ snapshot: { task_id: 'other', final_response: 'REJECT is not JSON' } }));
  }
  const count = rows(f, 'trigger_state_recorded').length;
  t.diagnostic(`observational calls=200 trigger rows=${count}`);
  assert.ok(count <= 10);
  assert.equal(f.ledger.triggerRevision, revision);
  for (let i = 0; i < 200; i++) {
    await f.result(await f.call('read'), success());
    await f.turn();
  }
  assert.ok(rows(f, 'trigger_state_recorded').length <= 10, 'idle signal saturates after two turns');
  assert.deepEqual(replayLedger(f.entries), f.ledger.state);
});

test('compact checkpoints are bounded at 32 deltas, settlement, compaction and epoch changes', async t => {
  const f = fixture();
  t.after(f.close);
  for (let i = 0; i < 32; i++) await f.result(await f.call('write', {}), success());
  assert.equal(f.ledger.jobFacts.progress_revision, 32);
  assert.equal(rows(f, 'progress_recorded').length, 0);
  const checkpoints = () => rows(f, 'trigger_state_recorded').filter(e => e.data.checkpoint);
  assert.equal(checkpoints().length, 2);
  await f.fail();
  await f.emit('agent_end');
  await f.emit('agent_end');
  await f.fail();
  await f.emit('session_compact');
  f.ledger.append({ type: 'seed_bound', seed: { hash: 'new' }, job_epoch: 2 });
  assert.equal(checkpoints().length, 5);
  const revision = f.ledger.triggerRevision;
  f.ledger.append(checkpoints().at(-1).data);
  assert.equal(f.ledger.triggerRevision, revision);
  assert.equal(checkpoints().length, 5);
  for (const { data } of checkpoints()) {
    assert.equal(data.v, 2);
    assert.ok(JSON.stringify(data.checkpoint).length < 1000);
  }
  assert.deepEqual(replayLedger(JSON.parse(JSON.stringify(f.entries))), f.ledger.state);
});

test('a rejected progress append cannot spend a nudge or poison redelivery', async t => {
  const f = fixture();
  t.after(f.close);
  await f.fail();
  const call = await f.call();
  const before = f.ledger.state;
  const append = f.pi.appendEntry;
  f.pi.appendEntry = (type, data) => {
    if (data.type === 'trigger_state_recorded') throw new Error('disk full');
    append(type, data);
  };
  await assert.rejects(f.result(call), /disk full/);
  assert.deepEqual(f.ledger.state, before);
  f.pi.appendEntry = append;
  assert.ok((await f.result(call)).patch);
  assert.equal(f.ledger.jobFacts.counters.failure_nudges, 1);
  assert.deepEqual(replayLedger(f.entries), f.ledger.state);
});

test('finish waits without spending for workers, open todos alone, and outstanding verifier fixes', async t => {
  const f = fixture();
  t.after(f.close);
  rpc(f, { task_id: 'worker', run_epoch: 1, status: 'running' });
  assert.equal((await f.finish()).details.status, 'not_ready');
  rpc(f, { task_id: 'worker', run_epoch: 1, status: 'completed' });
  await f.result(await f.call('todo'), success(todo('pending')));
  assert.equal((await f.finish()).details.status, 'milestone_armed');
  await f.result(await f.call('todo'), success(todo('completed')));
  await f.result(await f.call('task_output', { task_id: 'review' }), success({
    snapshot: { task_id: 'review', run_epoch: 1, final_response: JSON.stringify(verify('needs-fix')) },
  }));
  assert.equal((await f.finish()).details.status, 'not_ready');
  assert.equal(rows(f, 'nudge_recorded').length, 0);
  rpc(f, { task_id: 'review', run_epoch: 2, final_response: verify('confirmed') });
  assert.equal((await f.finish()).details.status, 'nudge');
});

test('Atlas trace deduplicates RPC, wake and output verdicts with under 15% journal volume', async t => {
  const f = fixture();
  t.after(f.close);
  const review = { task_id: 'r1', run_epoch: 1, status: 'completed', final_response: verify('reject') };
  await f.result(await f.call('todo'), success(todo('pending')));
  rpc(f, review);
  for (let i = 0; i < 100; i++) {
    await f.result(await f.call(['brief', 'read', 'task_output'][i % 3], { status: 'in_progress' }),
      success({ snapshot: review }));
  }
  const second = { ...review, task_id: 'r2' };
  const wake = () => f.emit('message_end', { message: { customType: 'omo-senpi:wake',
    details: { producerDetails: [review, second] } } });
  await wake();
  const revision = f.ledger.triggerRevision;
  f.ledger.rebuild(JSON.parse(JSON.stringify(f.entries)));
  await wake();
  rpc(f, review, second);
  assert.equal(f.ledger.triggerRevision, revision);
  assert.deepEqual(f.ledger.jobFacts.nudges.map(n => n.source), ['verifier_reject_streak']);
  rpc(f, { ...second, run_epoch: 2, final_response: verify('confirmed') });
  await f.result(await f.call('todo'), success(todo('completed')));
  await f.finish();
  assert.deepEqual(f.ledger.jobFacts.nudges.map(n => n.kind), ['failure', 'completion']);
  const baseline = 2 * 102 + 1; // legacy tool admissions + results + finish
  t.diagnostic(`Atlas journal rows=${f.entries.length}/${baseline} (${(100 * f.entries.length / baseline).toFixed(2)}%)`);
  assert.ok(f.entries.length < 0.15 * baseline);
  assert.deepEqual(replayLedger(JSON.parse(JSON.stringify(f.entries))), f.ledger.state);
  assert.equal(f.calls.executeTool.length, 0);
  assert.equal(f.calls.sendMessage.length, 1);
  assert.ok(f.calls.sendMessage.every(([, opts]) => opts.triggerTurn === false && opts.deliverAs !== 'followUp'));
});

test('owned updates never qualify as workers, stalls, or retries, including retired ids', async t => {
  const f = fixture();
  t.after(f.close);
  await f.emit('session_start');
  f.ledger.append({ type: 'oracle_assigned', oracle_task_id: 'ours' });
  f.ledger.append({ type: 'oracle_retired', oracle_task_id: 'ours' });
  const revision = f.ledger.triggerRevision;
  f.pi.events.emit('senpi:extension-rpc-event', { name: 'omo.task.updated',
    data: { parent_session_id: 'other-session', tasks: [{ task_id: 'wrong', status: 'running' }] } });
  for (let run_epoch = 1; run_epoch <= 3; run_epoch++) {
    const task = { task_id: 'ours', run_epoch, status: 'failed', retry: true, work_item_id: 'oracle' };
    rpc(f, task);
    await f.emit('task_updated', { ...task, status: 'running' });
  }
  assert.equal(f.ledger.triggerRevision, revision);
  await f.emit('task_updated', { task_id: 'theirs', status: 'running' });
  assert.equal((await f.finish()).details.status, 'not_ready');
  rpc(f, { task_id: 'theirs', status: 'completed' });
  assert.equal((await f.finish()).details.status, 'nudge');
  assert.deepEqual(f.ledger.jobFacts.nudges.map(n => n.kind), ['completion']);
  await f.emit('session_shutdown');
  assert.equal(f.pi.events.listenerCount('senpi:extension-rpc-event'), 0);
});

test('retry and guard signals use failure budget, not completion budget', async t => {
  const f = fixture();
  t.after(f.close);
  for (const attempt of [2, 3]) {
    await f.result(await f.call('task', { attempt, work_item_id: 'work' }), success({ task_id: `t${attempt}` }));
  }
  await f.turn();
  await f.result(await f.call('read'), success());
  await f.turn();
  await f.emit('message_end', { message: { customType: 'loop-guard:notice' } });
  assert.deepEqual(f.ledger.jobFacts.nudges.map(n => [n.kind, n.source]),
    [['failure', 'task_retry_loop'], ['failure', 'orchestrator_stall']]);
});

test('nested omo-senpi:wake details[] with omitted run_epoch settles revived tasks', async t => {
  const f = fixture();
  t.after(f.close);
  await f.result(await f.call('task', { work_item_id: 'w1', run_in_background: true }),
    success({ task_id: 'worker-1', run_epoch: 0 }));
  await f.result(await f.call('task_send', { to: 'worker-1' }),
    success({ kind: 'revived', task_id: 'worker-1', run_epoch: 1 }));
  assert.equal((await f.finish()).details.status, 'not_ready');
  await f.emit('message_end', {
    message: {
      customType: 'omo-senpi:wake',
      details: {
        producerDetails: [
          { customType: 'senpi-task.completion', details: [{ task_id: 'worker-1', status: 'completed' }] },
        ],
      },
    },
  });
  assert.deepEqual(f.ledger.triggerState.active_background_tasks, []);
  assert.equal((await f.finish()).details.status, 'nudge');
  assert.deepEqual(replayLedger(f.entries), f.ledger.state);
});
