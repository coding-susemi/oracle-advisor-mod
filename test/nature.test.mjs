// allow: SIZE_OK — Todo 7 allowlist restricts test edits to test/nature.test.mjs (5 suites covering v2 classification, ancestry, eval nestedCalls dedup, persistence, and restore).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePi } from './helpers/fake-pi.mjs';
import { registerNature, getNature, noteJobOpen, restore, RING_SIZE } from '../src/nature.mjs';

function setup(options = {}) {
  const sessionId = options.sessionId ?? `s-${Math.random().toString(36).slice(2)}`;
  const fake = createFakePi({ ...options, sessionId });
  const runtime = options.runtime ?? {};
  const nature = registerNature(fake.pi, runtime);
  let seq = 0;
  const call = (toolName, input, toolCallId = `${toolName}-${++seq}`, extra = {}) =>
    fake.emit('tool_call', { toolName, toolCallId, input, ...extra });
  const result = (toolName, toolCallId, extra = {}) =>
    fake.emit('tool_result', { toolName, toolCallId, isError: false, content: [], ...extra });
  const task = (input, toolCallId = `t-${++seq}`, extra = {}) => call('task', input, toolCallId, extra);
  const input = (source = 'interactive', text = 'hello') => fake.emit('input', { source, text });
  const persisted = () => fake.calls.appendEntry.filter(([type]) => type === 'oracle-advisor-nature');
  return { fake, runtime, nature, call, result, task, input, persisted, sessionId };
}

describe('nature classification (v2 4-nature)', () => {
  const cases = [
    ['visual_ui_3d by category', { category: 'visual-engineering', prompt: 'draw button' }, 'visual_ui_3d'],
    ['visual_ui_3d by Loadout', { category: 'deep-low', prompt: 'x\nLoadout: frontend' }, 'visual_ui_3d'],
    ['lowlevel_debug by Loadout', { category: 'deep-low', prompt: 'trace\nLoadout: debugging\nmore' }, 'lowlevel_debug'],
    ['architecture_plan by ultrabrain', { category: 'ultrabrain', prompt: 'design' }, 'architecture_plan'],
    ['architecture_plan by unspecified-high', { category: 'unspecified-high', prompt: 'plan' }, 'architecture_plan'],
    ['architecture_plan by Loadout', { category: 'deep-low', prompt: 'x\nLoadout: hyperplan' }, 'architecture_plan'],
    ['code_spec_review by deep', { category: 'deep', prompt: 'audit contract' }, 'code_spec_review'],
    ['code_spec_review by Loadout', { category: 'deep-low', prompt: 'x\nLoadout: review-work' }, 'code_spec_review'],
    ['neutral when nothing matches', { category: 'deep-low', prompt: 'no loadout here' }, 'neutral'],
    ['mixed on single item matching two natures', { category: 'deep', prompt: 'x\nLoadout: debugging' }, 'mixed'],
    ['mixed on batch mixing two natures', {
      tasks: [{ category: 'visual-engineering', prompt: 'a' }, { category: 'deep-low', prompt: 'b\nLoadout: debugging' }],
    }, 'mixed'],
    ['ignores armed load_skills without Loadout', { category: 'deep-low', prompt: 'plain', load_skills: ['debugging'] }, 'neutral'],
    ['strips backticks in Loadout', { category: 'deep-low', prompt: 'x\nLoadout: `debugging`' }, 'lowlevel_debug'],
    ['treats Loadout none as empty', { category: 'deep-low', prompt: 'x\nLoadout: none - no skills', load_skills: ['debugging'] }, 'neutral'],
    ['batch inherits top-level category', { category: 'visual-engineering', tasks: [{ prompt: 'a' }, { prompt: 'b' }] }, 'visual_ui_3d'],
    ['item own category overrides inherited', { category: 'visual-engineering', tasks: [{ category: 'deep-low', prompt: 'a' }] }, 'neutral'],
  ];
  for (const [label, taskInput, expected] of cases) {
    it(label, async () => {
      const { task, runtime, sessionId } = setup();
      await task(taskInput);
      assert.equal(runtime.nature.forConsult(sessionId, 'work'), expected);
    });
  }
});

describe('ancestry and oracle_consult descendant guards', () => {
  it('observes task nested inside eval, workflow, and eval->workflow', async () => {
    const s1 = setup();
    await s1.call('eval', { code: '' }, 'eval-1');
    await s1.task({ category: 'visual-engineering', prompt: 'ui' }, 'eval-1/1', { parentToolCallId: 'eval-1' });
    assert.equal(s1.runtime.nature.forConsult(s1.sessionId, 'work'), 'visual_ui_3d');

    const s2 = setup();
    await s2.call('workflow', { action: 'run' }, 'wf-1');
    await s2.task({ category: 'deep', prompt: 'review' }, 'wf-1/1', { parentToolCallId: 'wf-1' });
    assert.equal(s2.runtime.nature.forConsult(s2.sessionId, 'work'), 'code_spec_review');

    const s3 = setup();
    await s3.call('eval', { code: '' }, 'eval-2');
    await s3.call('workflow', { action: 'run' }, 'eval-2/1', { parentToolCallId: 'eval-2' });
    await s3.task({ category: 'ultrabrain', prompt: 'arch' }, 'eval-2/1/1', { parentToolCallId: 'eval-2/1' });
    assert.equal(s3.runtime.nature.forConsult(s3.sessionId, 'work'), 'architecture_plan');
  });

  it('ignores oracle_consult direct child and grandchild tasks including nested eval', async () => {
    const { call, result, task, runtime, persisted, sessionId } = setup();
    await call('oracle_consult', { kind: 'work', question: 'check' }, 'oc-1');
    await task({ category: 'visual-engineering', prompt: 'direct' }, 'oc-1/1', { parentToolCallId: 'oc-1' });
    await call('eval', { code: '' }, 'oc-1/2', { parentToolCallId: 'oc-1' });
    await task({ category: 'deep', prompt: 'grandchild' }, 'oc-1/2/1', { parentToolCallId: 'oc-1/2' });
    await result('eval', 'oc-1/2', {
      parentToolCallId: 'oc-1',
      nestedCalls: { complete: true, calls: [{ id: 'oc-1/2/2', name: 'task', arguments: { category: 'ultrabrain', prompt: 'nested' } }] },
    });
    assert.equal(runtime.nature.forConsult(sessionId, 'work'), 'neutral');
    assert.equal(runtime.nature.getState(sessionId).counter, 0);
    assert.equal(persisted().length, 0);
  });

  it('ignores eval->oracle_consult->task while observing sibling eval->task', async () => {
    const { call, result, task, runtime, sessionId } = setup();
    await call('eval', { code: '' }, 'eval-mix');
    await call('oracle_consult', { kind: 'work', question: 'q' }, 'eval-mix/1', { parentToolCallId: 'eval-mix' });
    await task({ category: 'visual-engineering', prompt: 'consult' }, 'eval-mix/1/1', { parentToolCallId: 'eval-mix/1' });
    await result('eval', 'eval-mix', {
      nestedCalls: {
        complete: true,
        calls: [
          { id: 'eval-mix/1', name: 'oracle_consult', arguments: { kind: 'work', question: 'q' } },
          { id: 'eval-mix/1/1', name: 'task', arguments: { category: 'visual-engineering', prompt: 'consult' } },
          { id: 'eval-mix/2', name: 'task', arguments: { category: 'deep', prompt: 'sibling' } },
        ],
      },
    });
    assert.equal(runtime.nature.forConsult(sessionId, 'work'), 'code_spec_review');
    assert.equal(runtime.nature.getState(sessionId).counter, 1);
  });

  it('does not record subagent_type-only calls or pollute the ring', async () => {
    const { task, runtime, sessionId } = setup();
    noteJobOpen(sessionId);
    await task({ subagent_type: 'oracle', prompt: 'advise' });
    await task({ category: 'visual-engineering', prompt: 'kept' });
    for (let i = 0; i < RING_SIZE; i += 1) await task({ subagent_type: 'oracle', prompt: `n${i}` }, `n-${i}`);
    assert.equal(runtime.nature.forConsult(sessionId, 'completion'), 'visual_ui_3d');
  });

  it('ignores non-task tools, background/child sessions, and extension input', async () => {
    const { task, call, input, runtime, sessionId } = setup();
    await call('read', { path: 'x' }, 'r1');
    for (const bad of [null, { tasks: 'not-array' }, { tasks: [{ prompt: 'no cat' }] }]) await task(bad);
    assert.equal(runtime.nature.forConsult(sessionId, 'work'), 'neutral');

    const bg = setup({ sessionKind: 'background', sessionId: 'bg-child' });
    await bg.task({ category: 'visual-engineering', prompt: 'x' });
    await bg.result('eval', 'bg-e', { nestedCalls: { complete: true, calls: [{ id: 'bg-e/1', name: 'task', arguments: { category: 'deep', prompt: 'x' } }] } });
    assert.equal(bg.runtime.nature.forConsult('bg-child', 'work'), 'neutral');

    for (const sessionFile of ['owned/senpi-task/children/a/s.jsonl', 'C:/x/Senpi-Task/Children/a/s.jsonl']) {
      const child = setup({ sessionKind: 'interactive', sessionFile });
      await child.task({ category: 'visual-engineering', prompt: 'hidden' });
      assert.equal(child.runtime.nature.forConsult(child.sessionId, 'work'), 'neutral');
    }

    await task({ category: 'visual-engineering', prompt: 'early' });
    await input('extension', '/oracle status');
    assert.equal(runtime.nature.forConsult(sessionId, 'work'), 'visual_ui_3d');
  });
});

describe('eval tool_result nestedCalls reconciliation and deduplication', () => {
  it('extracts structured task calls from nestedCalls.calls[] and details.toolCalls[] fallback', async () => {
    const s1 = setup();
    await s1.call('eval', { code: '' }, 'e1');
    await s1.result('eval', 'e1', {
      nestedCalls: { complete: true, calls: [{ id: 'e1/1', name: 'task', arguments: { category: 'visual-engineering', prompt: 'ui' } }] },
    });
    assert.equal(s1.runtime.nature.forConsult(s1.sessionId, 'work'), 'visual_ui_3d');

    const s2 = setup();
    await s2.call('eval', { code: '' }, 'e2');
    await s2.result('eval', 'e2', {
      nestedCalls: { calls: 'corrupt-fallback' },
      details: { toolCalls: [{ name: 'task', input: { category: 'ultrabrain', prompt: 'design' } }] },
    });
    assert.equal(s2.runtime.nature.forConsult(s2.sessionId, 'work'), 'architecture_plan');
  });

  it('deduplicates by canonical toolCallId across nested wrappers while recording unseen siblings', async () => {
    const { call, result, task, runtime, persisted, sessionId } = setup();
    await call('eval', { code: '' }, 'e-dedup');
    await call('workflow', { action: 'run' }, 'e-dedup/1', { parentToolCallId: 'e-dedup' });
    await task({ category: 'visual-engineering', prompt: 'ui' }, 'e-dedup/1/1', { parentToolCallId: 'e-dedup/1' });
    await result('eval', 'e-dedup', {
      nestedCalls: {
        complete: true,
        calls: [
          { id: 'e-dedup/1', name: 'workflow', arguments: { action: 'run' } },
          { id: 'e-dedup/1/1', name: 'task', arguments: { category: 'visual-engineering', prompt: 'ui' } },
          { id: 'e-dedup/2', name: 'task', arguments: { category: 'deep', prompt: 'review' } },
        ],
      },
    });
    assert.equal(runtime.nature.getState(sessionId).counter, 2);
    assert.equal(runtime.nature.forConsult(sessionId, 'work'), 'code_spec_review');
    assert.deepEqual(persisted().map(([, d]) => [d.sequence, d.nature]), [[1, 'visual_ui_3d'], [2, 'code_spec_review']]);
  });

  it('deduplicates by (parentToolCallId, ordinal, argsDigest) and keeps distinct ordinals', async () => {
    const s1 = setup();
    await s1.call('eval', { code: '' }, 'e-key');
    await s1.task({ category: 'visual-engineering', prompt: 'draw' }, 'e-key/1', { parentToolCallId: 'e-key' });
    await s1.result('eval', 'e-key', {
      details: { toolCalls: [{ name: 'task', arguments: { prompt: 'draw', category: 'visual-engineering' } }] },
    });
    assert.equal(s1.runtime.nature.getState(s1.sessionId).counter, 1);
    assert.equal(s1.persisted().length, 1);

    const s2 = setup();
    const identical = { name: 'task', arguments: { category: 'deep', prompt: 'same' } };
    await s2.call('eval', { code: '' }, 'e-two');
    await s2.result('eval', 'e-two', { details: { toolCalls: [identical, identical] } });
    assert.equal(s2.runtime.nature.getState(s2.sessionId).counter, 2);
    await s2.result('eval', 'e-two', { details: { toolCalls: [identical, identical] } });
    assert.equal(s2.runtime.nature.getState(s2.sessionId).counter, 2);
  });

  it('never parses JS code strings and safely handles malformed or circular nestedCalls', async () => {
    const { call, result, runtime, sessionId } = setup();
    await call('eval', { code: "tool.task({ category: 'visual-engineering', prompt: 'fake' })" }, 'e-str');
    await result('eval', 'e-str', { nestedCalls: 'bad' });
    await result('eval', 'e-str', { nestedCalls: { calls: 'bad' } });
    await result('eval', 'e-str', {
      nestedCalls: {
        complete: false,
        calls: [
          null, 42, 'task()', {},
          { id: 'e-str/1', name: 'task' },
          { id: 'e-str/2', name: 'task', arguments: '{"category":"visual-engineering"}' },
          { id: 'e-str/3', name: 'task', arguments: ['visual-engineering'] },
        ],
      },
    });
    assert.equal(runtime.nature.forConsult(sessionId, 'work'), 'neutral');
    assert.equal(runtime.nature.getState(sessionId).counter, 0);

    const cyclic = { category: 'deep', prompt: 'cycle' };
    cyclic.self = cyclic;
    await result('eval', 'e-cyc', { details: { toolCalls: [{ name: 'task', arguments: cyclic }] } });
    assert.equal(runtime.nature.forConsult(sessionId, 'work'), 'code_spec_review');
  });
});

describe('persistence and reload restore(branch, ctx)', () => {
  it('persists on initial observation and nature changes with compact schema and never stores prompts', async () => {
    const ledger = { jobFacts: { job_id: 'J4', job_epoch: 2, status: 'active' } };
    const { task, persisted } = setup({ runtime: { ledger } });
    await task({ category: 'deep-low', prompt: 'secret-plain' });
    await task({ category: 'deep-low', prompt: 'secret-plain-2' });
    assert.equal(persisted().length, 1);
    await task({ category: 'visual-engineering', prompt: 'secret-ui-1' });
    await task({ category: 'visual-engineering', prompt: 'secret-ui-2' });
    assert.equal(persisted().length, 2);
    await task({ category: 'deep', prompt: 'secret-review' });
    await task({ category: 'deep-low', prompt: 'secret-neutral-1' });
    await task({ category: 'deep-low', prompt: 'secret-neutral-2' });

    const records = persisted().map(([, data]) => data);
    assert.deepEqual(records, [
      { v: 1, nature: 'neutral', sequence: 1, job_id: 'J4', job_epoch: 2 },
      { v: 1, nature: 'visual_ui_3d', sequence: 3, job_id: 'J4', job_epoch: 2 },
      { v: 1, nature: 'code_spec_review', sequence: 5, job_id: 'J4', job_epoch: 2 },
      { v: 1, nature: 'neutral', sequence: 6, job_id: 'J4', job_epoch: 2 },
    ]);
    assert.equal(JSON.stringify(records).includes('secret-'), false);
  });

  it('eval visual-engineering survives reload via restore(branch, ctx) including post-job-open re-persist', async () => {
    const ledger = { jobFacts: null };
    const s1 = setup({ runtime: { ledger } });
    await s1.task({ category: 'visual-engineering', prompt: 'pre-job' });
    ledger.jobFacts = { job_id: 'J1', job_epoch: 1, status: 'active' };
    s1.fake.pi.appendEntry('oracle-advisor', { type: 'job_opened', job_id: 'J1', job_epoch: 1 });
    noteJobOpen(s1.sessionId);
    await s1.call('eval', { code: '' }, 'e-survive');
    await s1.task({ category: 'visual-engineering', prompt: 'build 3d' }, 'e-survive/1', { parentToolCallId: 'e-survive' });
    await s1.result('eval', 'e-survive', {
      nestedCalls: { complete: true, calls: [{ id: 'e-survive/1', name: 'task', arguments: { category: 'visual-engineering', prompt: 'build 3d' } }] },
    });

    const savedBranch = structuredClone(s1.fake.entries);
    const s2 = setup({ entries: savedBranch });
    restore(savedBranch, s2.fake.ctx);
    assert.equal(s2.runtime.nature.forConsult(s2.sessionId, 'work'), 'visual_ui_3d');
    assert.equal(s2.runtime.nature.forConsult(s2.sessionId, 'completion'), 'visual_ui_3d');
  });

  it('preserves noteJobOpen, input horizons, and RING_SIZE = 64 eviction across reload', async () => {
    const s1 = setup();
    await s1.task({ category: 'visual-engineering', prompt: 'before reload' });
    const saved = structuredClone(s1.fake.entries);

    const s2 = setup();
    s2.runtime.nature.restore(saved, s2.fake.ctx);
    noteJobOpen(s2.sessionId);
    assert.equal(s2.runtime.nature.forConsult(s2.sessionId, 'work'), 'neutral');

    const s3 = setup();
    restore(saved, s3.fake.ctx);
    await s3.input('interactive', 'new turn');
    assert.equal(s3.runtime.nature.forConsult(s3.sessionId, 'work'), 'neutral');

    const s4 = setup();
    restore([...saved, { type: 'message', message: { role: 'user', content: 'next' } }], s4.fake.ctx);
    assert.equal(s4.runtime.nature.forConsult(s4.sessionId, 'work'), 'neutral');

    const evictBranch = [{ type: 'custom', customType: 'oracle-advisor', data: { type: 'job_opened', job_id: 'J9', job_epoch: 1 } }];
    for (let i = 1; i <= RING_SIZE + 2; i += 1) {
      evictBranch.push({ type: 'custom', customType: 'oracle-advisor-nature', data: { v: 1, nature: 'visual_ui_3d', sequence: i, job_id: 'J9', job_epoch: 1 } });
    }
    const s5 = setup();
    restore(evictBranch, s5.fake.ctx);
    const state = s5.runtime.nature.getState(s5.sessionId);
    assert.equal(state.records.length, RING_SIZE);
    assert.equal(state.counter, RING_SIZE + 2);
    assert.equal(state.maxEvictedAt, 2);
    assert.equal(s5.runtime.nature.forConsult(s5.sessionId, 'completion'), 'neutral');
    assert.equal(s5.runtime.nature.forConsult(s5.sessionId, 'work'), 'visual_ui_3d');
  });

  it('skips corrupt, malformed, and wrong-version entries safely and refuses child sessions', () => {
    const entry = data => ({ type: 'custom', customType: 'oracle-advisor-nature', data });
    const branch = [
      null, 'bad', 123, entry(null),
      entry({ v: 2, nature: 'visual_ui_3d', sequence: 1, job_id: null, job_epoch: null }),
      entry({ v: 1, nature: 'INVALID', sequence: 2, job_id: null, job_epoch: null }),
      entry({ v: 1, nature: 'visual_ui_3d', sequence: 0, job_id: null, job_epoch: null }),
      entry({ v: 1, nature: 'visual_ui_3d', sequence: 3, job_id: 99, job_epoch: null }),
      entry({ v: 1, nature: 'visual_ui_3d', sequence: 4, job_id: 'J1', job_epoch: 0 }),
      entry({ v: 1, nature: 'architecture_plan', sequence: 5, job_id: 'J1', job_epoch: 1 }),
    ];
    const s = setup();
    restore('not-an-array', s.fake.ctx);
    restore(branch, s.fake.ctx);
    assert.equal(s.runtime.nature.forConsult(s.sessionId, 'work'), 'architecture_plan');
    assert.equal(s.runtime.nature.getState(s.sessionId).records.length, 1);

    const child = setup({ sessionFile: 'owned/senpi-task/children/c1/s.jsonl' });
    restore(branch, child.fake.ctx);
    assert.equal(child.runtime.nature.forConsult(child.sessionId, 'work'), 'neutral');
  });
});

describe('nature freshness horizons', () => {
  it('work consult respects owner input, session start, job open, and newest fresh record', async () => {
    const s1 = setup();
    await s1.task({ category: 'visual-engineering', prompt: 'early' });
    await s1.input('interactive', '/ulw-execute plan');
    assert.equal(s1.runtime.nature.forConsult(s1.sessionId, 'work'), 'neutral');
    await s1.task({ category: 'deep-low', prompt: 'late\nLoadout: debugging' });
    assert.equal(s1.runtime.nature.forConsult(s1.sessionId, 'work'), 'lowlevel_debug');
    assert.equal(getNature(s1.sessionId, 'work'), 'lowlevel_debug');

    const s2 = setup();
    await s2.task({ category: 'visual-engineering', prompt: 'early' });
    s2.runtime.nature.noteSessionStart?.({ reason: 'started' }, s2.fake.ctx);
    assert.equal(s2.runtime.nature.forConsult(s2.sessionId, 'work'), 'neutral');

    const s3 = setup();
    await s3.task({ category: 'visual-engineering', prompt: 'early' });
    noteJobOpen(s3.sessionId);
    assert.equal(s3.runtime.nature.forConsult(s3.sessionId, 'work'), 'neutral');
    await s3.task({ category: 'deep-low', prompt: 'late\nLoadout: debugging' });
    assert.equal(s3.runtime.nature.forConsult(s3.sessionId, 'work'), 'lowlevel_debug');
  });

  it('completion consult requires uniform non-neutral records since job open without eviction', async () => {
    const s1 = setup();
    noteJobOpen(s1.sessionId);
    await s1.task({ category: 'deep-low', prompt: 'a\nLoadout: debugging' });
    await s1.task({ category: 'deep-low', prompt: 'b\nLoadout: debugging' });
    assert.equal(s1.runtime.nature.forConsult(s1.sessionId, 'completion'), 'lowlevel_debug');

    const s2 = setup();
    noteJobOpen(s2.sessionId);
    await s2.task({ category: 'deep-low', prompt: 'a\nLoadout: debugging' });
    await s2.task({ category: 'visual-engineering', prompt: 'b' });
    assert.equal(s2.runtime.nature.forConsult(s2.sessionId, 'completion'), 'neutral');

    const s3 = setup();
    noteJobOpen(s3.sessionId);
    await s3.task({ category: 'visual-engineering', prompt: 'design' });
    await s3.task({ category: 'deep-low', prompt: 'plain' });
    assert.equal(s3.runtime.nature.forConsult(s3.sessionId, 'completion'), 'neutral');

    const s4 = setup();
    noteJobOpen(s4.sessionId);
    for (let i = 0; i < RING_SIZE + 1; i += 1) {
      await s4.task({ category: 'deep-low', prompt: `w${i}\nLoadout: debugging` }, `evict-${i}`);
    }
    assert.equal(s4.runtime.nature.forConsult(s4.sessionId, 'completion'), 'neutral');
    assert.equal(s4.runtime.nature.forConsult(s4.sessionId, 'work'), 'lowlevel_debug');
  });
});

describe('adversarial regression fixes (findings 1-6)', () => {
  it('F1: cold restore of REAL emitted branch matches live eviction (65x visual), neutral+visual, and 2x visual', async () => {
    // 1a: 65x visual-engineering emits at most 2 compact rows and preserves eviction + completion=neutral
    const ledger1 = { jobFacts: { job_id: 'J65', job_epoch: 1, status: 'active' } };
    const live65 = setup({ runtime: { ledger: ledger1 } });
    live65.fake.pi.appendEntry('oracle-advisor', { type: 'job_opened', job_id: 'J65', job_epoch: 1 });
    noteJobOpen(live65.sessionId);
    for (let i = 0; i < RING_SIZE + 1; i += 1) {
      await live65.task({ category: 'visual-engineering', prompt: `secret-ui-${i}` }, `v65-${i}`);
    }
    assert.equal(live65.persisted().length, 2);
    assert.equal(live65.runtime.nature.getState(live65.sessionId).counter, RING_SIZE + 1);
    assert.equal(live65.runtime.nature.getState(live65.sessionId).maxEvictedAt, 1);
    assert.equal(live65.runtime.nature.forConsult(live65.sessionId, 'completion'), 'neutral');
    assert.equal(live65.runtime.nature.forConsult(live65.sessionId, 'work'), 'visual_ui_3d');

    const cold65 = setup();
    restore(structuredClone(live65.fake.entries), cold65.fake.ctx);
    const cold65State = cold65.runtime.nature.getState(cold65.sessionId);
    assert.equal(cold65State.counter, RING_SIZE + 1);
    assert.equal(cold65State.maxEvictedAt, 1);
    assert.equal(cold65.runtime.nature.forConsult(cold65.sessionId, 'completion'), 'neutral');
    assert.equal(cold65.runtime.nature.forConsult(cold65.sessionId, 'work'), 'visual_ui_3d');

    // 1b: neutral + visual preserves completion=neutral across cold restore
    const ledger2 = { jobFacts: { job_id: 'JNV', job_epoch: 1, status: 'active' } };
    const liveNV = setup({ runtime: { ledger: ledger2 } });
    liveNV.fake.pi.appendEntry('oracle-advisor', { type: 'job_opened', job_id: 'JNV', job_epoch: 1 });
    noteJobOpen(liveNV.sessionId);
    await liveNV.task({ category: 'deep-low', prompt: 'plain neutral' });
    await liveNV.task({ category: 'visual-engineering', prompt: 'ui task' });
    assert.equal(liveNV.runtime.nature.forConsult(liveNV.sessionId, 'completion'), 'neutral');
    assert.equal(liveNV.runtime.nature.forConsult(liveNV.sessionId, 'work'), 'visual_ui_3d');

    const coldNV = setup();
    restore(structuredClone(liveNV.fake.entries), coldNV.fake.ctx);
    assert.equal(coldNV.runtime.nature.getState(coldNV.sessionId).counter, 2);
    assert.equal(coldNV.runtime.nature.forConsult(coldNV.sessionId, 'completion'), 'neutral');
    assert.equal(coldNV.runtime.nature.forConsult(coldNV.sessionId, 'work'), 'visual_ui_3d');

    // 1c: 2x identical visual emits only 1 row and preserves completion=visual_ui_3d
    const ledger3 = { jobFacts: { job_id: 'J2V', job_epoch: 1, status: 'active' } };
    const live2V = setup({ runtime: { ledger: ledger3 } });
    live2V.fake.pi.appendEntry('oracle-advisor', { type: 'job_opened', job_id: 'J2V', job_epoch: 1 });
    noteJobOpen(live2V.sessionId);
    await live2V.task({ category: 'visual-engineering', prompt: 'ui 1' });
    await live2V.task({ category: 'visual-engineering', prompt: 'ui 2' });
    assert.equal(live2V.persisted().length, 1);

    const cold2V = setup();
    restore(structuredClone(live2V.fake.entries), cold2V.fake.ctx);
    assert.equal(cold2V.runtime.nature.forConsult(cold2V.sessionId, 'completion'), 'visual_ui_3d');
    assert.equal(cold2V.runtime.nature.forConsult(cold2V.sessionId, 'work'), 'visual_ui_3d');

    // 1d: gapped branch missing seq 1 after job_opened treats completion as neutral
    const gapped = setup();
    restore([
      { type: 'custom', customType: 'oracle-advisor', data: { type: 'job_opened', job_id: 'JG', job_epoch: 1 } },
      { type: 'custom', customType: 'oracle-advisor-nature', data: { v: 1, nature: 'visual_ui_3d', sequence: 2, job_id: 'JG', job_epoch: 1 } },
    ], gapped.fake.ctx);
    assert.equal(gapped.runtime.nature.forConsult(gapped.sessionId, 'completion'), 'neutral');
    assert.equal(gapped.runtime.nature.forConsult(gapped.sessionId, 'work'), 'visual_ui_3d');
  });

  it('F2: restore() resets sessionStart on distinct branches and branchSwitch:true while preserving on same-branch reload', () => {
    const branchA = [
      { type: 'custom', id: 'a-1', customType: 'oracle-advisor-nature', data: { v: 1, nature: 'code_spec_review', sequence: 1, job_id: null, job_epoch: null } },
      { type: 'custom', id: 'a-2', customType: 'oracle-advisor-nature', data: { v: 1, nature: 'lowlevel_debug', sequence: 2, job_id: null, job_epoch: null } },
    ];
    const branchB2 = [
      { type: 'custom', id: 'b-1', customType: 'oracle-advisor-nature', data: { v: 1, nature: 'architecture_plan', sequence: 1, job_id: null, job_epoch: null } },
      { type: 'custom', id: 'b-2', customType: 'oracle-advisor-nature', data: { v: 1, nature: 'visual_ui_3d', sequence: 2, job_id: null, job_epoch: null } },
    ];
    const branchB3 = [
      ...branchB2,
      { type: 'custom', id: 'b-3', customType: 'oracle-advisor-nature', data: { v: 1, nature: 'visual_ui_3d', sequence: 3, job_id: null, job_epoch: null } },
    ];

    const s = setup({ sessionId: 'shared-branch-session' });
    restore(branchA, s.fake.ctx);
    s.runtime.nature.noteSessionStart({ reason: 'started' }, s.fake.ctx);
    assert.equal(s.runtime.nature.getState(s.sessionId).sessionStart, 2);

    // Restoring distinct branch B (2 records) must NOT inherit branch A's sessionStart=2
    restore(branchB2, s.fake.ctx);
    assert.equal(s.runtime.nature.getState(s.sessionId).sessionStart, 0);
    assert.equal(s.runtime.nature.forConsult(s.sessionId, 'work'), 'visual_ui_3d');

    // Same check when B has counter=3 after noteSessionStart on A
    restore(branchA, s.fake.ctx);
    s.runtime.nature.noteSessionStart({ reason: 'started' }, s.fake.ctx);
    restore(branchB3, s.fake.ctx);
    assert.equal(s.runtime.nature.getState(s.sessionId).sessionStart, 0);
    assert.equal(s.runtime.nature.forConsult(s.sessionId, 'work'), 'visual_ui_3d');

    // Same-branch reload preserves sessionStart; explicit branchSwitch:true always resets it
    restore(branchA, s.fake.ctx);
    s.runtime.nature.noteSessionStart({ reason: 'started' }, s.fake.ctx);
    restore(branchA, s.fake.ctx);
    assert.equal(s.runtime.nature.getState(s.sessionId).sessionStart, 2);
    assert.equal(s.runtime.nature.forConsult(s.sessionId, 'work'), 'neutral');

    s.runtime.nature.restore(branchA, s.fake.ctx, { branchSwitch: true });
    assert.equal(s.runtime.nature.getState(s.sessionId).sessionStart, 0);
    assert.equal(s.runtime.nature.forConsult(s.sessionId, 'work'), 'lowlevel_debug');
  });

  it('F3: restore() rejects duplicate and regressing persisted sequences without resurrecting nature across user input', () => {
    const entry = (nature, sequence, job_id = null, job_epoch = null) =>
      ({ type: 'custom', customType: 'oracle-advisor-nature', data: { v: 1, nature, sequence, job_id, job_epoch } });

    const s1 = setup();
    restore([
      entry('visual_ui_3d', 1),
      { type: 'message', message: { role: 'user', content: 'next turn' } },
      entry('visual_ui_3d', 1),
    ], s1.fake.ctx);
    assert.equal(s1.runtime.nature.getState(s1.sessionId).records.length, 1);
    assert.equal(s1.runtime.nature.getState(s1.sessionId).counter, 1);
    assert.equal(s1.runtime.nature.forConsult(s1.sessionId, 'work'), 'neutral');

    const s2 = setup();
    restore([
      entry('visual_ui_3d', 5),
      entry('code_spec_review', 3),
    ], s2.fake.ctx);
    assert.equal(s2.runtime.nature.getState(s2.sessionId).records.length, 1);
    assert.equal(s2.runtime.nature.getState(s2.sessionId).counter, 5);
    assert.equal(s2.runtime.nature.forConsult(s2.sessionId, 'work'), 'visual_ui_3d');

    // New job epoch/id with restarted sequence 1 is accepted cleanly after job_opened
    const s3 = setup();
    restore([
      { type: 'custom', customType: 'oracle-advisor', data: { type: 'job_opened', job_id: 'J1', job_epoch: 1 } },
      entry('code_spec_review', 4, 'J1', 1),
      { type: 'custom', customType: 'oracle-advisor', data: { type: 'job_opened', job_id: 'J2', job_epoch: 1 } },
      entry('visual_ui_3d', 1, 'J2', 1),
    ], s3.fake.ctx);
    assert.equal(s3.runtime.nature.forConsult(s3.sessionId, 'work'), 'visual_ui_3d');
    assert.equal(s3.runtime.nature.forConsult(s3.sessionId, 'completion'), 'visual_ui_3d');
  });

  it('F4: deduplication records newly encountered tuple/id aliases on already-seen observations', async () => {
    const { call, task, result, runtime, sessionId } = setup();
    const args = { category: 'visual-engineering', prompt: 'build panel' };
    await call('eval', { code: '' }, 'e');
    await task(args, 't-canon', { parentToolCallId: 'e' });
    await result('eval', 'w', {
      nestedCalls: { complete: true, calls: [{ id: 't-canon', name: 'task', arguments: args }] },
    });
    await result('eval', 'w', {
      details: { toolCalls: [{ name: 'task', arguments: args }] },
    });
    assert.equal(runtime.nature.getState(sessionId).counter, 1);

    // Reverse: tuple seen first without id, then same tuple with id, then same id under another wrapper
    const s2 = setup();
    await s2.result('eval', 'w1', {
      details: { toolCalls: [{ name: 'task', arguments: args }] },
    });
    await s2.result('eval', 'w1', {
      nestedCalls: { complete: true, calls: [{ id: 't-rev', name: 'task', arguments: args }] },
    });
    await s2.result('eval', 'w2', {
      nestedCalls: { complete: true, calls: [{ id: 't-rev', name: 'task', arguments: args }] },
    });
    assert.equal(s2.runtime.nature.getState(s2.sessionId).counter, 1);
  });

  it('F5: result-only oracle_consult descendant filtering is order-independent', async () => {
    const { result, runtime, sessionId } = setup();
    await result('eval', 'e-rev', {
      nestedCalls: {
        complete: true,
        calls: [
          { id: 'ocB/1', name: 'task', arguments: { category: 'visual-engineering', prompt: 'descendant' } },
          { id: 'ocB', name: 'oracle_consult', arguments: { kind: 'work', question: 'check' } },
        ],
      },
    });
    assert.equal(runtime.nature.getState(sessionId).counter, 0);
    assert.equal(runtime.nature.forConsult(sessionId, 'work'), 'neutral');

    const s2 = setup();
    await s2.result('eval', 'e-chain', {
      nestedCalls: {
        complete: true,
        calls: [
          { id: 't-deep', parentToolCallId: 'w-mid', name: 'task', arguments: { category: 'deep', prompt: 'descendant' } },
          { id: 'w-mid', parentToolCallId: 'ocC', name: 'eval', arguments: {} },
          { id: 'ocC', name: 'oracle_consult', arguments: { kind: 'work', question: 'check' } },
        ],
      },
    });
    assert.equal(s2.runtime.nature.getState(s2.sessionId).counter, 0);
    assert.equal(s2.runtime.nature.forConsult(s2.sessionId, 'work'), 'neutral');
  });

  it('F6: malformed nested task entries do not mutate ancestry before argument validation', async () => {
    const { result, runtime, sessionId } = setup();
    await result('eval', 'e-bad', {
      nestedCalls: {
        complete: true,
        calls: [
          { id: 'e-bad/1', name: 'task', arguments: null },
          { id: 'e-bad/2', name: 'task', arguments: 'not-an-object' },
          { id: 'e-bad/3', name: 'task', arguments: ['array'] },
          { id: 'e-bad/4', name: 'task' },
        ],
      },
    });
    const state = runtime.nature.getState(sessionId);
    assert.equal(state.ancestry.size, 0);
    assert.equal(state.seenCallIds.size, 0);
    assert.equal(state.seenCallKeys.size, 0);
    assert.equal(state.counter, 0);
  });
});
