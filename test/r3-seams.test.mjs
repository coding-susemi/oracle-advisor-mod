import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeFiles } from '../scripts/build.mjs';
import {
  familyOf,
  driverFamilyOf,
  readDriver,
  validateRouting,
  validateRoutingV1,
  validateRoutingV2,
  loadEffectiveRoutingTable,
  pickProfileForAdvisor,
  classifyNature,
  resolveAdvisor,
  resolveAdvisorV1,
  resolveAdvisorV2,
  loadTaskNature,
  loadDefaultRouting,
} from '../src/seams.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURES_DIR = join(ROOT, 'test/fixtures/r3-seams');

const V1_NATURE_TABLE = {
  v: 1,
  design: { categories: ['visual-engineering'], skills: ['visual-qa'] },
  lowlevel: { categories: [], skills: ['debugging'] },
};

const V1_GEMINI_TABLE = {
  v: 1,
  profiles: {
    claude: { model: 'anthropic-subscription/claude-opus-5-5:max', family: 'claude' },
    gpt: { model: 'chatgpt-subscription/gpt-6-astra:high', family: 'gpt' },
    gemini: { model: 'antigravity-ocx/google-antigravity/gemini-4-neon:xhigh', family: 'gemini' },
  },
  by_family: {
    claude: { work: 'gpt', completion: 'gpt' },
    gpt: { work: 'claude', completion: 'claude' },
    other: { work: 'claude', completion: 'gpt' },
  },
  by_agent: {},
  by_nature: { design: 'claude', lowlevel: 'gpt' },
};

const ALLOWED_V2_MODELS = new Set([
  'dori-google/claude-opus-5-5:high',
  'dori-google/gemini-4-neon:xhigh',
  'chatgpt-subscription/gpt-6.3-astra:high',
  'chatgpt-subscription/gpt-6.3-astra:xhigh',
]);

function readJsonFixture(name) {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, name), 'utf8'));
}

test('fixture routing.default.json is byte-equal to config/routing.default.json with zero retired providers', () => {
  const configBytes = readFileSync(join(ROOT, 'config/routing.default.json'));
  const fixtureBytes = readFileSync(join(FIXTURES_DIR, 'routing.default.json'));
  assert.ok(configBytes.equals(fixtureBytes));

  const raw = configBytes.toString('utf8');
  for (const retired of ['anthropic-subscription', 'antigravity-ocx', 'ollama', 'gpt-6-astra']) {
    assert.equal(raw.includes(retired), false, `default routing must not reference retired token: ${retired}`);
  }
  const parsed = JSON.parse(raw);
  assert.equal(parsed.v, 2);
  assert.equal(parsed.profiles.claude.model, 'dori-google/claude-opus-5-5:high');
});

test('runtimeFiles detects both config files via new URL literals in src/seams.mjs', () => {
  const files = runtimeFiles(ROOT, 'src/seams.mjs');
  assert.ok(files.includes('config/routing.default.json'), 'must include routing.default.json');
  assert.ok(files.includes('config/task-nature.json'), 'must include task-nature.json');
});

test('loaders read v2 task-nature and v2 routing default configs cleanly', () => {
  const nature = loadTaskNature();
  assert.equal(nature.v, 2);
  assert.deepEqual(Object.keys(nature).filter(k => k !== 'v').sort(), [
    'architecture_plan', 'code_spec_review', 'lowlevel_debug', 'visual_ui_3d',
  ]);
  assert.ok(nature.visual_ui_3d.categories.includes('visual-engineering'));
  assert.ok(nature.lowlevel_debug.skills.includes('debugging'));
  assert.ok(nature.architecture_plan.categories.includes('ultrabrain'));
  assert.ok(nature.code_spec_review.categories.includes('deep'));

  const routing = loadDefaultRouting();
  assert.equal(routing.v, 2);
  assert.deepEqual(routing.profiles, {
    claude: { model: 'dori-google/claude-opus-5-5:high', family: 'claude' },
    neon: { model: 'dori-google/gemini-4-neon:xhigh', family: 'gemini' },
    'astra-high': { model: 'chatgpt-subscription/gpt-6.3-astra:high', family: 'gpt' },
    'astra-xhigh': { model: 'chatgpt-subscription/gpt-6.3-astra:xhigh', family: 'gpt' },
  });
  assert.deepEqual(routing.by_agent, {
    atlas: { work: 'claude', completion: 'neon' },
    sisyphus: { work: 'claude', completion: 'claude' },
    hephaestus: { work: 'claude', completion: 'neon' },
  });
  assert.deepEqual(routing.by_nature, {
    visual_ui_3d: 'astra-high',
    lowlevel_debug: 'astra-xhigh',
    architecture_plan: 'neon',
    code_spec_review: 'claude',
  });
  assert.deepEqual(routing.escalation, {
    after_work_recurrence: { from_profiles: ['claude', 'neon'], to: 'astra-xhigh' },
  });
});

test('familyOf preserves v1 classification (claude, gpt, other, unknown; gemini-4-neon stays other)', () => {
  const cases = [
    ['claude-opus-5-5', 'claude'],
    ['anthropic/claude-3-5-sonnet', 'claude'],
    ['CLAUDE-sonnet', 'claude'],
    ['gpt-6-astra', 'gpt'],
    ['gpt-6.3-astra', 'gpt'],
    ['gpt-4o', 'gpt'],
    ['openai/gpt-5', 'other'],
    ['gemini-4-neon', 'other'],
    ['antigravity-ocx/google-antigravity/gemini-4-neon', 'other'],
    ['deepseek-r1', 'other'],
    ['llama-3', 'other'],
    ['', 'unknown'],
    [null, 'unknown'],
    [undefined, 'unknown'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(familyOf(input), expected, `familyOf(${String(input)})`);
  }
});

test('driverFamilyOf classifies 6 driver families and unknown across raw ids and pins', () => {
  const cases = [
    ['claude-opus-5-5', 'claude'],
    ['dori-google/claude-opus-5-5:high', 'claude'],
    ['CLAUDE-sonnet', 'claude'],
    ['gemini-4-neon', 'gemini_pro'],
    ['dori-google/gemini-4-neon:xhigh', 'gemini_pro'],
    ['gemini-2.5-pro', 'gemini_pro'],
    ['gemini-3-pro-preview', 'gemini_pro'],
    ['antigravity-ocx/google-antigravity/gemini-4-neon:xhigh', 'gemini_pro'],
    ['gemini-helium', 'gemini_fast'],
    ['dori-google/gemini-helium:high', 'gemini_fast'],
    ['gemini-2.5-flash', 'gemini_fast'],
    ['gemini-2.5-flash-lite', 'gemini_fast'],
    ['gpt-6.3-astra', 'gpt'],
    ['chatgpt-subscription/gpt-6.3-astra:high', 'gpt'],
    ['gpt-4o', 'gpt'],
    ['openai/gpt-5', 'gpt'],
    ['o1', 'gpt'],
    ['o1-preview', 'gpt'],
    ['o3', 'gpt'],
    ['o3-mini', 'gpt'],
    ['o4-mini', 'gpt'],
    ['openai-codex/gpt-5.3-codex:high', 'gpt'],
    ['codex-mini', 'gpt'],
    ['deepseek-v4.1-flash', 'deepseek'],
    ['opencode-go/deepseek-v4.1-flash:max', 'deepseek'],
    ['deepseek-r1', 'deepseek'],
    ['llama-3', 'other'],
    ['qwen-3', 'other'],
    ['gemini-2.0-exp', 'other'],
    ['', 'unknown'],
    ['   ', 'unknown'],
    ['dori-google/', 'unknown'],
    [null, 'unknown'],
    [undefined, 'unknown'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(driverFamilyOf(input), expected, `driverFamilyOf(${String(input)})`);
  }
});

test('readDriver extracts newest valid primary-agent entry and ignores malformed ones', () => {
  assert.equal(readDriver(readJsonFixture('driver-branch-none.json')), null);
  assert.deepEqual(readDriver(readJsonFixture('driver-branch-atlas.json')), { schemaVersion: 1, agentId: 'atlas' });
  assert.equal(readDriver(readJsonFixture('driver-branch-malformed.json')), null);
  assert.deepEqual(readDriver(readJsonFixture('driver-branch-two-entries.json')), { schemaVersion: 1, agentId: 'atlas' });

  const fallbackBranch = [
    { type: 'custom', customType: 'primary-agent/v1', data: { schemaVersion: 1, agentId: 'sisyphus' } },
    { type: 'custom', customType: 'primary-agent/v1', data: { schemaVersion: 99, agentId: 'atlas' } },
  ];
  assert.deepEqual(readDriver(fallbackBranch), { schemaVersion: 1, agentId: 'sisyphus' });
});

test('validateRouting preserves v1 validation and catches all v1 invalid fixtures', () => {
  const legacyRouting = readJsonFixture('routing-legacy-claude-gpt.json');
  assert.deepEqual(validateRouting(legacyRouting), { valid: true, error: null });
  assert.deepEqual(validateRoutingV1(legacyRouting), { valid: true, error: null });
  assert.deepEqual(validateRouting(V1_GEMINI_TABLE), { valid: true, error: null });

  const unpinnedLegacy = structuredClone(legacyRouting);
  unpinnedLegacy.profiles.claude = {};
  assert.deepEqual(validateRouting(unpinnedLegacy), { valid: true, error: null });

  const legacyGeminiOther = structuredClone(legacyRouting);
  legacyGeminiOther.profiles.gemini = {
    model: 'antigravity-ocx/google-antigravity/gemini-4-neon:xhigh',
    family: 'other',
  };
  assert.deepEqual(validateRouting(legacyGeminiOther), { valid: true, error: null });

  const invalidFixtures = [
    ['invalid-unknown-key.json', 'unknown_extra_key'],
    ['invalid-bad-pin.json', 'does not match pin grammar provider/model[:level]'],
    ['invalid-family-mismatch.json', 'does not match detected family'],
    ['invalid-missing-completion.json', 'must contain exactly work and completion'],
  ];
  for (const [fixture, substr] of invalidFixtures) {
    const res = validateRouting(readJsonFixture(fixture));
    assert.equal(res.valid, false, fixture);
    assert.ok(res.error.includes(substr), `${fixture}: ${res.error}`);
  }

  assert.equal(validateRouting(null).valid, false);
  assert.equal(validateRouting('not an object').valid, false);

  const mutations = [
    ['bad profile name', t => { t.profiles['Invalid_Name!'] = {}; }, 'invalid profile name: Invalid_Name!'],
    ['gpt declared other', t => { t.profiles.gpt.family = 'other'; }, 'does not match detected family "gpt"'],
    ['unknown agent', t => { t.by_agent['unknown-agent'] = { work: 'claude', completion: 'claude' }; }, 'invalid agent id in by_agent: unknown-agent'],
    ['extra nature', t => { t.by_nature.extra = 'claude'; }, 'by_nature must contain exactly design and lowlevel'],
    ['extra family', t => { t.by_family.extra = { work: 'claude', completion: 'gpt' }; }, 'by_family must contain exactly claude, gpt, other'],
    ['by_family.gemini', t => { t.by_family.gemini = { work: 'claude', completion: 'gpt' }; }, 'by_family must contain exactly claude, gpt, other'],
  ];
  for (const [label, mutate, substr] of mutations) {
    const copy = structuredClone(V1_GEMINI_TABLE);
    mutate(copy);
    const res = validateRouting(copy);
    assert.equal(res.valid, false, label);
    assert.ok(res.error.includes(substr), `${label}: ${res.error}`);
  }

  for (const model of [
    'anthropic-subscription/claude-opus-5-5:max',
    'chatgpt-subscription/gpt-6-astra:high',
    'ollama/deepseek-v4.1-flash:off',
  ]) {
    const copy = structuredClone(V1_GEMINI_TABLE);
    copy.profiles.gemini.model = model;
    const res = validateRouting(copy);
    assert.equal(res.valid, false);
    assert.ok(res.error.includes('does not match detected family'));
  }

  for (const fam of ['claude', 'gpt']) {
    const copy = structuredClone(V1_GEMINI_TABLE);
    copy.profiles.gemini.family = fam;
    const res = validateRouting(copy);
    assert.equal(res.valid, false);
    assert.ok(res.error.includes('does not match detected family "other"'));
  }

  for (const badModel of [
    'antigravity-ocx//gemini-4-neon:xhigh',
    '/google-antigravity/gemini-4-neon:xhigh',
    'antigravity-ocx/google-antigravity/',
    'antigravity-ocx/google-antigravity/gemini-4-neon:',
    'gemini-4-neon:xhigh',
  ]) {
    const copy = structuredClone(V1_GEMINI_TABLE);
    copy.profiles.gemini.model = badModel;
    const res = validateRouting(copy);
    assert.equal(res.valid, false);
    assert.ok(res.error.includes('does not match pin grammar provider/model[:level]'));
  }
});

test('validateRouting validates v2 default and minimal tables and rejects invalid v2 shapes', () => {
  const defaultV2 = loadDefaultRouting();
  assert.deepEqual(validateRouting(defaultV2), { valid: true, error: null });
  assert.deepEqual(validateRoutingV2(defaultV2), { valid: true, error: null });

  // Minimal valid v2 table (only by_family.other, no escalation, underscored profile name)
  const minimalV2 = {
    v: 2,
    profiles: {
      claude: { model: 'dori-google/claude-opus-5-5:high', family: 'claude' },
      astra_high: { model: 'chatgpt-subscription/gpt-6.3-astra:high', family: 'gpt' },
    },
    by_family: { other: { work: 'claude', completion: 'claude' } },
    by_agent: {},
    by_nature: { custom_task: 'astra_high' },
  };
  assert.deepEqual(validateRouting(minimalV2), { valid: true, error: null });

  const invalidCases = [
    ['unsupported v:3', t => { t.v = 3; }, 'unsupported version'],
    ['unknown top-level key', t => { t.extra = true; }, 'unknown top-level key'],
    ['invalid profile name', t => { t.profiles['Bad-Name!'] = {}; }, 'invalid profile name'],
    ['gemini declared other in v2', t => { t.profiles.neon.family = 'other'; }, 'does not match detected family'],
    ['invalid profile family gemini_pro', t => { t.profiles.neon.family = 'gemini_pro'; }, 'must be claude, gpt, gemini, or other'],
    ['missing by_family.other', t => { delete t.by_family.other; }, 'by_family.other'],
    ['unknown by_family key gemini', t => { t.by_family.gemini = { work: 'claude', completion: 'neon' }; }, 'invalid family key'],
    ['unknown by_agent key', t => { t.by_agent.rogue = { work: 'claude', completion: 'neon' }; }, 'invalid agent id'],
    ['invalid by_nature key chars', t => { t.by_nature['Bad Key!'] = 'claude'; }, 'invalid nature key'],
    ['reserved by_nature neutral', t => { t.by_nature.neutral = 'claude'; }, 'invalid nature key'],
    ['reserved by_nature mixed', t => { t.by_nature.mixed = 'claude'; }, 'invalid nature key'],
    ['by_nature unknown profile', t => { t.by_nature.visual_ui_3d = 'ghost'; }, 'must name an existing profile'],
    ['escalation unknown key', t => { t.escalation.extra = {}; }, 'unknown key in escalation'],
    ['escalation empty from_profiles', t => { t.escalation.after_work_recurrence.from_profiles = []; }, 'non-empty array'],
    ['escalation unknown from profile', t => { t.escalation.after_work_recurrence.from_profiles = ['ghost']; }, 'must name an existing profile'],
    ['escalation unknown to profile', t => { t.escalation.after_work_recurrence.to = 'ghost'; }, 'must name an existing profile'],
    ['escalation missing to', t => { delete t.escalation.after_work_recurrence.to; }, 'must contain exactly from_profiles and to'],
  ];
  for (const [label, mutate, substr] of invalidCases) {
    const copy = structuredClone(defaultV2);
    mutate(copy);
    const res = validateRouting(copy);
    assert.equal(res.valid, false, label);
    assert.ok(res.error.includes(substr), `${label}: ${res.error}`);
  }
});

test('loadEffectiveRoutingTable prefers routing.v2.json, falls back to routing.json, and degrades corrupt v2 with 1 warning', t => {
  const dir = mkdtempSync(join(tmpdir(), 'seams-routing-loader-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rDir = join(dir, 'oracle-advisor');
  mkdirSync(rDir, { recursive: true });
  const v1Path = join(rDir, 'routing.json');
  const v2Path = join(rDir, 'routing.v2.json');

  // 1. Absent agentDir or absent files
  assert.equal(loadEffectiveRoutingTable({ agentDir: null }).status, 'table_absent');
  const absent = loadEffectiveRoutingTable({ agentDir: dir });
  assert.equal(absent.status, 'table_absent');
  assert.equal(absent.table_state, 'absent');
  assert.equal(absent.table, null);
  assert.equal(absent.file, null);
  assert.equal(absent.warned, false);

  // 2. Fallback to v1 routing.json when routing.v2.json is absent
  const legacy = readJsonFixture('routing-legacy-claude-gpt.json');
  writeFileSync(v1Path, JSON.stringify(legacy));
  const v1Loaded = loadEffectiveRoutingTable({ agentDir: dir });
  assert.equal(v1Loaded.status, 'valid');
  assert.equal(v1Loaded.table_state, 'valid');
  assert.equal(v1Loaded.file, 'routing.json');
  assert.equal(v1Loaded.version, 1);
  assert.deepEqual(v1Loaded.table, legacy);

  // 3. Valid routing.v2.json takes precedence over routing.json
  const v2Default = loadDefaultRouting();
  writeFileSync(v2Path, JSON.stringify(v2Default));
  const v2Loaded = loadEffectiveRoutingTable(dir);
  assert.equal(v2Loaded.status, 'valid');
  assert.equal(v2Loaded.table_state, 'valid');
  assert.equal(v2Loaded.file, 'routing.v2.json');
  assert.equal(v2Loaded.version, 2);
  assert.deepEqual(v2Loaded.table, v2Default);

  // 4. Corrupt routing.v2.json degrades cleanly to table_invalid with 1 warning (NEVER silent v1 model!)
  writeFileSync(v2Path, '{not-valid-json');
  const notices = [];
  const notified = new Set();
  const ctx = { ui: { notify: (msg, level) => notices.push({ msg, level }) } };
  const firstCorrupt = loadEffectiveRoutingTable({ agentDir: dir, sessionId: 's1', notified, ctx });
  assert.equal(firstCorrupt.status, 'table_invalid');
  assert.equal(firstCorrupt.table, null);
  assert.equal(firstCorrupt.file, 'routing.v2.json');
  assert.ok(firstCorrupt.table_state.startsWith('invalid: '));
  assert.equal(firstCorrupt.warned, true);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, 'warning');
  assert.ok(notices[0].msg.includes('routing.v2.json'));

  const secondCorrupt = loadEffectiveRoutingTable({ agentDir: dir, sessionId: 's1', notified, ctx });
  assert.equal(secondCorrupt.status, 'table_invalid');
  assert.equal(secondCorrupt.table, null);
  assert.equal(secondCorrupt.warned, false);
  assert.equal(notices.length, 1, 'warning must fire once per session');

  // 5. Schema-invalid v2 table in routing.v2.json also degrades with 1 warning
  const badV2 = structuredClone(v2Default);
  delete badV2.by_family.other;
  writeFileSync(v2Path, JSON.stringify(badV2));
  const customWarnings = [];
  const schemaInvalid = loadEffectiveRoutingTable({
    agentDir: dir,
    sessionId: 's2',
    notified,
    onWarning: (msg, info) => customWarnings.push({ msg, info }),
  });
  assert.equal(schemaInvalid.status, 'table_invalid');
  assert.equal(schemaInvalid.table, null);
  assert.equal(schemaInvalid.file, 'routing.v2.json');
  assert.ok(schemaInvalid.error.includes('by_family.other'));
  assert.equal(schemaInvalid.warned, true);
  assert.equal(customWarnings.length, 1);
  assert.equal(customWarnings[0].info.file, 'routing.v2.json');
});

test('classifyNature preserves v1 2-nature behavior and Arsenal Loadout line-break rules', () => {
  assert.equal(classifyNature(readJsonFixture('task-single-design.json'), V1_NATURE_TABLE), 'design');
  assert.equal(classifyNature(readJsonFixture('task-batch-mixed.json'), V1_NATURE_TABLE), 'mixed');
  assert.equal(classifyNature(readJsonFixture('task-loadout-none.json'), V1_NATURE_TABLE), 'neutral');
  assert.equal(classifyNature(readJsonFixture('task-loadout-backticks.json'), V1_NATURE_TABLE), 'design');
  assert.equal(classifyNature(readJsonFixture('task-armed-skills-ignored.json'), V1_NATURE_TABLE), 'neutral');
  assert.equal(classifyNature(readJsonFixture('task-subagent-only.json'), V1_NATURE_TABLE), 'neutral');

  assert.equal(classifyNature({ prompt: 'Debug crash\nLoadout: debugging' }, V1_NATURE_TABLE), 'neutral');
  assert.equal(classifyNature({ category: 'quick', prompt: 'Debug crash\nLoadout: debugging' }, V1_NATURE_TABLE), 'lowlevel');
  assert.equal(classifyNature({ category: 'visual-engineering', prompt: 'Fix CSS\nLoadout: debugging' }, V1_NATURE_TABLE), 'mixed');
  assert.equal(classifyNature(null, V1_NATURE_TABLE), 'neutral');
  assert.equal(classifyNature(123, V1_NATURE_TABLE), 'neutral');

  // Arsenal line break separators (\r, \u2028, \u2029) & first Loadout line wins
  assert.equal(classifyNature({ category: 'quick', prompt: 'First\rLoadout: debugging' }, V1_NATURE_TABLE), 'lowlevel');
  assert.equal(classifyNature({ category: 'quick', prompt: 'First\u2028Loadout: debugging' }, V1_NATURE_TABLE), 'lowlevel');
  assert.equal(classifyNature({ category: 'quick', prompt: 'First\u2029Loadout: debugging' }, V1_NATURE_TABLE), 'lowlevel');
  assert.equal(classifyNature({ category: 'quick', prompt: 'Loadout: visual-qa\u2029debugging' }, V1_NATURE_TABLE), 'design');
  assert.equal(classifyNature({ category: 'quick', prompt: 'Loadout: visual-qa\rdebugging' }, V1_NATURE_TABLE), 'design');
  assert.equal(classifyNature({ category: 'quick', prompt: 'Loadout: visual-qa\u2028debugging' }, V1_NATURE_TABLE), 'design');
  assert.equal(classifyNature({ category: 'quick', prompt: 'x Loadout: debugging' }, V1_NATURE_TABLE), 'neutral');
  assert.equal(classifyNature({ category: 'quick', prompt: 'x Loadout: visual-qa\nLoadout: debugging' }, V1_NATURE_TABLE), 'lowlevel');
  assert.equal(classifyNature({ category: 'quick', prompt: 'Loadout: debugging\nLoadout: visual-qa' }, V1_NATURE_TABLE), 'lowlevel');
  assert.equal(classifyNature({ category: 'quick', prompt: 'Loadout: none\nLoadout: debugging' }, V1_NATURE_TABLE), 'neutral');

  const tableWithNoneSkill = {
    v: 1,
    design: { categories: [], skills: [] },
    lowlevel: { categories: [], skills: ['none'] },
  };
  assert.equal(classifyNature({ category: 'quick', prompt: 'Loadout: none' }, tableWithNoneSkill), 'neutral');
});

test('classifyNature classifies shipped v2 4-nature config cleanly', () => {
  const v2Nature = loadTaskNature();
  const cases = [
    ['visual-engineering category', { category: 'visual-engineering', prompt: 'Build modal' }, 'visual_ui_3d'],
    ['visual-qa + frontend loadout', readJsonFixture('task-loadout-backticks.json'), 'visual_ui_3d'],
    ['formframe-3d loadout', { category: 'quick', prompt: 'Render scene\nLoadout: formframe-3d' }, 'visual_ui_3d'],
    ['debugging loadout', { category: 'quick', prompt: 'Trace crash\nLoadout: debugging' }, 'lowlevel_debug'],
    ['fast-optimize loadout', { category: 'quick', prompt: 'Tune kernel\nLoadout: fast-optimize' }, 'lowlevel_debug'],
    ['ultrabrain category', { category: 'ultrabrain', prompt: 'Evaluate design' }, 'architecture_plan'],
    ['unspecified-high category', { category: 'unspecified-high', prompt: 'Plan refactor' }, 'architecture_plan'],
    ['hyperplan loadout', { category: 'quick', prompt: 'Plan\nLoadout: hyperplan' }, 'architecture_plan'],
    ['deep category', { category: 'deep', prompt: 'Audit invariants' }, 'code_spec_review'],
    ['programming loadout', { category: 'quick', prompt: 'Implement\nLoadout: programming' }, 'code_spec_review'],
    ['single item two natures -> mixed', { category: 'deep', prompt: 'Fix\nLoadout: debugging' }, 'mixed'],
    ['batch two natures -> mixed', readJsonFixture('task-batch-mixed.json'), 'mixed'],
    ['batch uniform + neutral', { tasks: [{ category: 'deep', prompt: 'a' }, { category: 'quick', prompt: 'b' }] }, 'code_spec_review'],
    ['armed load_skills ignored', readJsonFixture('task-armed-skills-ignored.json'), 'neutral'],
    ['loadout none', readJsonFixture('task-loadout-none.json'), 'neutral'],
    ['no category ignored', readJsonFixture('task-subagent-only.json'), 'neutral'],
  ];
  for (const [label, args, expected] of cases) {
    assert.equal(classifyNature(args, v2Nature), expected, label);
  }
});

test('resolveAdvisor preserves v1 resolution and maps v2 natures for v1 PIN_TABLE', () => {
  // v1 legacy matrix
  const table = V1_GEMINI_TABLE;
  assert.deepEqual(resolveAdvisor({ kind: 'work', mainFamily: 'claude', driver: 'atlas', nature: 'design', table }), {
    profile: 'claude', model: 'anthropic-subscription/claude-opus-5-5:max', source: 'by_nature', reason: 'design',
  });
  assert.deepEqual(resolveAdvisor({ kind: 'work', mainFamily: 'gpt', driver: 'atlas', nature: 'lowlevel', table }), {
    profile: 'gpt', model: 'chatgpt-subscription/gpt-6-astra:high', source: 'by_nature', reason: 'lowlevel',
  });
  const withAgent = structuredClone(table);
  withAgent.by_agent.atlas = { work: 'claude', completion: 'gpt' };
  assert.equal(resolveAdvisor({ kind: 'work', mainFamily: 'claude', driver: 'atlas', nature: 'design', table: withAgent }).source, 'by_nature');
  assert.equal(resolveAdvisor({ kind: 'work', mainFamily: 'claude', driver: 'atlas', nature: 'neutral', table: withAgent }).source, 'by_agent');
  assert.deepEqual(resolveAdvisor({ kind: 'completion', mainFamily: 'claude', driver: 'atlas', nature: 'neutral', table: withAgent }), {
    profile: 'gpt', model: 'chatgpt-subscription/gpt-6-astra:high', source: 'by_agent', reason: 'atlas:completion',
  });
  assert.deepEqual(resolveAdvisor({ kind: 'work', mainFamily: familyOf('gemini-4-neon'), driver: null, nature: 'neutral', table }), {
    profile: 'claude', model: 'anthropic-subscription/claude-opus-5-5:max', source: 'by_family', reason: 'other:work',
  });
  assert.deepEqual(resolveAdvisor({ kind: 'completion', mainFamily: familyOf('gemini-4-neon'), driver: null, nature: 'neutral', table }), {
    profile: 'gpt', model: 'chatgpt-subscription/gpt-6-astra:high', source: 'by_family', reason: 'other:completion',
  });
  assert.deepEqual(resolveAdvisor({ kind: 'work', mainFamily: 'unknown', driver: null, nature: 'neutral', table }), {
    profile: null, model: null, source: 'legacy', reason: 'family_unknown',
  });

  // qa/cases/r3-seams.mjs PIN_TABLE with v2 nature inputs
  const pinTable = {
    v: 1,
    profiles: { claude: {}, gpt: { model: 'oracle-qa-mock/gpt-6-astra:high', family: 'gpt' } },
    by_family: { claude: { work: 'gpt', completion: 'gpt' }, gpt: { work: 'claude', completion: 'claude' }, other: { work: 'claude', completion: 'gpt' } },
    by_agent: {},
    by_nature: { design: 'claude', lowlevel: 'gpt' },
  };
  assert.deepEqual(validateRouting(pinTable), { valid: true, error: null });
  assert.deepEqual(resolveAdvisorV1({ kind: 'work', mainFamily: 'claude', driver: null, nature: 'visual_ui_3d', table: pinTable }), {
    profile: 'claude', model: null, source: 'by_nature', reason: 'design',
  });
  assert.deepEqual(resolveAdvisor({ kind: 'work', mainFamily: 'gpt', driver: null, nature: 'lowlevel_debug', table: pinTable }), {
    profile: 'gpt', model: 'oracle-qa-mock/gpt-6-astra:high', source: 'by_nature', reason: 'lowlevel',
  });
  assert.deepEqual(resolveAdvisor({ kind: 'work', mainFamily: 'claude', driver: null, nature: 'architecture_plan', table: pinTable }), {
    profile: 'gpt', model: 'oracle-qa-mock/gpt-6-astra:high', source: 'by_family', reason: 'claude:work',
  });
});

test('resolveAdvisor v2 full matrix resolves only 3 valid models with 0% default GPT on by_agent/by_family/completion', () => {
  const table = loadDefaultRouting();
  const drivers = [null, 'atlas', 'sisyphus', 'hephaestus', 'prometheus'];
  const familyModels = [
    ['claude', 'dori-google/claude-opus-5-5:high'],
    ['gemini_pro', 'dori-google/gemini-4-neon:xhigh'],
    ['gemini_fast', 'dori-google/gemini-helium:high'],
    ['gpt', 'chatgpt-subscription/gpt-6.3-astra:high'],
    ['deepseek', 'opencode-go/deepseek-v4.1-flash:max'],
    ['other', 'local/llama-3:off'],
  ];
  const kinds = ['work', 'completion'];
  const natures = ['neutral', 'mixed', 'visual_ui_3d', 'lowlevel_debug', 'architecture_plan', 'code_spec_review'];

  let checked = 0;
  for (const driver of drivers) {
    for (const [expectedFam, mainModel] of familyModels) {
      assert.equal(driverFamilyOf(mainModel), expectedFam);
      for (const kind of kinds) {
        for (const nature of natures) {
          const res = resolveAdvisor({ kind, mainModel, driver, nature, table });
          checked += 1;
          assert.ok(ALLOWED_V2_MODELS.has(res.model), `unexpected model ${res.model} for ${driver}/${expectedFam}/${kind}/${nature}`);

          const isGpt = driverFamilyOf(res.model) === 'gpt';
          if (res.source === 'by_agent' || res.source === 'by_family') {
            assert.equal(isGpt, false, `0% default GPT violated on ${res.source} (${res.reason})`);
          }
          if (kind === 'completion') {
            assert.notEqual(res.source, 'by_nature', `by_nature must not apply on completion (${nature})`);
            assert.equal(isGpt, false, `completion must never default to GPT (${driver}/${expectedFam}/${nature})`);
          }
          const expectGpt = kind === 'work' && (nature === 'visual_ui_3d' || nature === 'lowlevel_debug');
          assert.equal(isGpt, expectGpt, `GPT strictly gated (${driver}/${expectedFam}/${kind}/${nature} -> ${res.profile})`);
          if (kind === 'work' && nature === 'visual_ui_3d') assert.equal(res.profile, 'astra-high');
          if (kind === 'work' && nature === 'lowlevel_debug') assert.equal(res.profile, 'astra-xhigh');
        }
      }
    }
  }
  assert.equal(checked, 360);

  // Spot-check exact v2 agent & family routes (neutral)
  const exactRoutes = [
    [{ kind: 'work', driver: 'atlas', mainModel: 'gemini-helium', nature: 'neutral' }, 'claude', 'by_agent', 'atlas:work'],
    [{ kind: 'completion', driver: 'atlas', mainModel: 'gemini-helium', nature: 'visual_ui_3d' }, 'neon', 'by_agent', 'atlas:completion'],
    [{ kind: 'work', driver: 'sisyphus', mainModel: 'gemini-4-neon', nature: 'neutral' }, 'claude', 'by_agent', 'sisyphus:work'],
    [{ kind: 'completion', driver: 'sisyphus', mainModel: 'gemini-4-neon', nature: 'lowlevel_debug' }, 'claude', 'by_agent', 'sisyphus:completion'],
    [{ kind: 'work', driver: 'hephaestus', mainModel: 'gpt-6.3-astra', nature: 'neutral' }, 'claude', 'by_agent', 'hephaestus:work'],
    [{ kind: 'completion', driver: 'hephaestus', mainModel: 'gpt-6.3-astra', nature: 'neutral' }, 'neon', 'by_agent', 'hephaestus:completion'],
    [{ kind: 'work', driver: null, mainModel: 'claude-opus-5-5', nature: 'neutral' }, 'neon', 'by_family', 'claude:work'],
    [{ kind: 'completion', driver: null, mainModel: 'claude-opus-5-5', nature: 'neutral' }, 'neon', 'by_family', 'claude:completion'],
    [{ kind: 'completion', driver: null, mainModel: 'gemini-4-neon', nature: 'neutral' }, 'claude', 'by_family', 'gemini_pro:completion'],
    [{ kind: 'completion', driver: null, mainModel: 'gemini-helium', nature: 'neutral' }, 'neon', 'by_family', 'gemini_fast:completion'],
    [{ kind: 'completion', driver: null, mainModel: 'deepseek-v4.1-flash', nature: 'neutral' }, 'neon', 'by_family', 'deepseek:completion'],
    [{ kind: 'work', driver: null, mainModel: 'gpt-6.3-astra', nature: 'neutral' }, 'claude', 'by_family', 'gpt:work'],
  ];
  for (const [args, profile, source, reason] of exactRoutes) {
    const res = resolveAdvisor({ ...args, table });
    assert.deepEqual(res, { profile, model: table.profiles[profile].model, source, reason });
  }
});

test('resolveAdvisor v2 enforces priority: main_pick > work escalation > work by_nature > by_agent > by_family > fallback', () => {
  const table = loadDefaultRouting();

  // 1. main_pick overrides escalation + by_nature + by_agent + by_family
  const picked = resolveAdvisorV2({
    kind: 'work',
    mainPick: 'claude',
    escalation: { eligible: true, priorProfile: 'neon' },
    nature: 'visual_ui_3d',
    driver: 'atlas',
    mainModel: 'claude-opus-5-5',
    table,
  });
  assert.deepEqual(picked, {
    profile: 'claude',
    model: 'dori-google/claude-opus-5-5:high',
    source: 'main_pick',
    reason: 'main:claude',
  });

  // Deterministic pick resolution across advisor tokens
  assert.equal(pickProfileForAdvisor(table, 'neon'), 'neon');
  assert.equal(pickProfileForAdvisor(table, 'gemini'), 'neon');
  assert.equal(pickProfileForAdvisor(table, 'astra'), 'astra-xhigh');
  assert.equal(pickProfileForAdvisor(table, 'gpt'), 'astra-xhigh');
  assert.equal(pickProfileForAdvisor(table, 'astra-high'), 'astra-high');

  // Unhonourable main_pick never silently substitutes another profile
  const unhonourable = resolveAdvisor({ kind: 'work', mainPick: 'unknown-advisor', driver: 'atlas', mainModel: 'gemini-helium', nature: 'neutral', table });
  assert.deepEqual(unhonourable, { profile: null, model: null, source: 'main_pick', reason: 'advisor_unavailable' });

  // 2. work escalation overrides by_nature (architecture_plan -> neon) when eligible & priorProfile in from_profiles
  const escalated = resolveAdvisor({
    kind: 'work',
    escalation: { eligible: true, priorProfile: 'claude' },
    nature: 'architecture_plan',
    driver: 'atlas',
    mainModel: 'gemini-helium',
    table,
  });
  assert.deepEqual(escalated, {
    profile: 'astra-xhigh',
    model: 'chatgpt-subscription/gpt-6.3-astra:xhigh',
    source: 'escalation',
    reason: 'after_work_recurrence',
  });

  // Escalation blocked on completion, ineligible flag, or non-from_profiles priorProfile
  const noEscCompletion = resolveAdvisor({
    kind: 'completion', escalation: true, nature: 'visual_ui_3d', driver: 'atlas', mainModel: 'gemini-helium', table,
  });
  assert.equal(noEscCompletion.source, 'by_agent');
  assert.equal(noEscCompletion.profile, 'neon');

  const noEscFromGpt = resolveAdvisor({
    kind: 'work', escalation: { eligible: true, priorProfile: 'astra-high' }, nature: 'architecture_plan', driver: 'atlas', mainModel: 'gemini-helium', table,
  });
  assert.equal(noEscFromGpt.source, 'by_nature');
  assert.equal(noEscFromGpt.profile, 'neon');

  const noEscFalse = resolveAdvisor({
    kind: 'work', escalation: { eligible: false, priorProfile: 'claude' }, nature: 'architecture_plan', driver: 'atlas', mainModel: 'gemini-helium', table,
  });
  assert.equal(noEscFalse.source, 'by_nature');
  assert.equal(noEscFalse.profile, 'neon');

  // 3. work by_nature overrides by_agent (atlas:work -> claude vs architecture_plan -> neon)
  const natureOverAgent = resolveAdvisor({
    kind: 'work', nature: 'architecture_plan', driver: 'atlas', mainModel: 'gemini-helium', table,
  });
  assert.deepEqual(natureOverAgent, {
    profile: 'neon', model: 'dori-google/gemini-4-neon:xhigh', source: 'by_nature', reason: 'architecture_plan',
  });

  // 4. by_agent overrides by_family (sisyphus:completion -> claude vs by_family.gpt:completion -> neon)
  const agentOverFamily = resolveAdvisor({
    kind: 'completion', nature: 'neutral', driver: 'sisyphus', mainModel: 'gpt-6.3-astra', table,
  });
  assert.deepEqual(agentOverFamily, {
    profile: 'claude', model: 'dori-google/claude-opus-5-5:high', source: 'by_agent', reason: 'sisyphus:completion',
  });

  // 5. Minimal v2 table missing deepseek falls back to by_family.other
  const minimalV2 = {
    v: 2,
    profiles: { claude: { model: 'dori-google/claude-opus-5-5:high', family: 'claude' }, neon: { model: 'dori-google/gemini-4-neon:xhigh', family: 'gemini' } },
    by_family: { other: { work: 'claude', completion: 'neon' } },
    by_agent: {},
    by_nature: {},
  };
  const fallbackOther = resolveAdvisor({ kind: 'completion', mainModel: 'deepseek-v4.1-flash', driver: null, nature: 'neutral', table: minimalV2 });
  assert.deepEqual(fallbackOther, {
    profile: 'neon', model: 'dori-google/gemini-4-neon:xhigh', source: 'by_family', reason: 'other:completion',
  });

  // 6. Unknown family with no driver -> legacy family_unknown; absent table -> legacy table_absent
  assert.deepEqual(resolveAdvisor({ kind: 'work', mainModel: '', driver: null, nature: 'neutral', table }), {
    profile: null, model: null, source: 'legacy', reason: 'family_unknown',
  });
  assert.deepEqual(resolveAdvisor({ kind: 'work', mainModel: 'claude-opus-5-5', driver: 'atlas', nature: 'neutral', table: null }), {
    profile: null, model: null, source: 'legacy', reason: 'table_absent',
  });
});
test('explicit advisor aliases never substitute unnamed family matches in either insertion order', () => {
  const custom = [['p1', { model: 'example/gpt-p1', family: 'gpt' }],
    ['p2', { model: 'example/gpt-p2', family: 'gpt' }],
    ['other-neon', { model: 'example/gemini-4-neon', family: 'gemini' }],
    ['other-claude', { model: 'example/claude-opus', family: 'claude' }]];
  for (const profiles of [Object.fromEntries(custom), Object.fromEntries(custom.toReversed())]) {
    const table = { v: 2, profiles, by_family: { other: { work: 'p1', completion: 'p2' } },
      by_agent: {}, by_nature: {} };
    assert.equal(validateRoutingV2(table).valid, true);
    for (const mainPick of ['astra', 'gpt', 'neon', 'gemini', 'claude']) {
      assert.deepEqual(resolveAdvisor({ kind: 'work', table, mainPick }),
        { profile: null, model: null, source: 'main_pick', reason: 'advisor_unavailable' });
    }
    assert.equal(pickProfileForAdvisor(table, 'p1'), 'p1');
  }
});
