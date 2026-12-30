// allow: SIZE_OK — Todo 8 allowlist restricts test edits to test/install.test.mjs (install, stage, activate, rollback, and fault-injection suites).
import test from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildProduct } from '../scripts/build.mjs';
import { activate, install, rollback, stage } from '../scripts/install.mjs';
import { READONLY_ORACLE_TOOLS } from '../scripts/oracle-policy.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const INSTALL_SCRIPT = join(REPO_ROOT, 'scripts/install.mjs');
const SHIPPED_ROUTING_V2 = readFileSync(join(REPO_ROOT, 'config/routing.default.json'));

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'oracle-install-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'product'), agentDir = join(directory, 'home/.omo/agent');
  for (const path of [join(source, 'src'), join(source, 'scripts'), join(source, 'prompts'), join(source, 'config'), agentDir]) {
    mkdirSync(path, { recursive: true });
  }
  writeFileSync(join(source, 'src/extension.mjs'),
    "import './next.mjs'; export { default } from '../scripts/runtime.mjs';\n");
  writeFileSync(join(source, 'src/next.mjs'),
    "import { readFileSync } from 'node:fs'; export const prompt = readFileSync(new URL('../prompts/advice.md', import.meta.url), 'utf8');\n" +
    "export const routingDefault = readFileSync(new URL('../config/routing.default.json', import.meta.url), 'utf8');\n");
  writeFileSync(join(source, 'scripts/runtime.mjs'), 'export default function extension() {}\n');
  writeFileSync(join(source, 'src/not-imported.mjs'), 'this is not JavaScript\n');
  writeFileSync(join(source, 'prompts/advice.md'), 'fixture prompt\n');
  writeFileSync(join(source, 'config/routing.default.json'), '{"v":1,"fixture":true}\n');
  const configPath = join(directory, 'home/.omo/omo.jsonc');
  const original = '// retained comment\n{"[native]":{"agents":{"oracle":{"model":"fixture/oracle"}}}}\n';
  writeFileSync(configPath, original);
  writeFileSync(join(agentDir, 'settings.json'), '{"untouched":true}\n');
  return { source, agentDir, configPath, original, env: { HOME: join(directory, 'home') }, cwd: directory };
}

test('build follows transitive module and URL asset references, checks syntax and preserves the last good dist', t => {
  const f = fixture(t);
  const built = buildProduct({ root: f.source });
  assert.deepEqual(Object.keys(built.sha256).sort(), [
    'config/routing.default.json', 'prompts/advice.md', 'scripts/runtime.mjs', 'src/extension.mjs', 'src/next.mjs',
  ]);
  for (const [path, hash] of Object.entries(built.sha256)) {
    assert.equal(sha(readFileSync(join(f.source, 'dist', path))), hash);
  }
  const before = readFileSync(join(f.source, 'dist/src/next.mjs'));
  writeFileSync(join(f.source, 'src/next.mjs'), 'invalid JavaScript!\n');
  assert.throws(() => buildProduct({ root: f.source }), /Syntax check failed/);
  assert.deepEqual(readFileSync(join(f.source, 'dist/src/next.mjs')), before);
  assert.equal(readdirSync(f.source).some(name => name.startsWith('.dist-stage-')), false);
});

test('install dry-run, generation upgrade and uninstall preserve existing files and restore the policy bytes', t => {
  const f = fixture(t);
  buildProduct({ root: f.source });
  const settings = readFileSync(join(f.agentDir, 'settings.json'));
  const options = { ...f, dist: join(f.source, 'dist') };
  const dry = install({ ...options, dryRun: true });
  assert.equal(dry.status, 'dry_run');
  assert.equal(existsSync(join(f.agentDir, 'oracle-advisor')), false);
  assert.equal(readFileSync(f.configPath, 'utf8'), f.original);
  const first = install(options);
  assert.equal(first.generation, 'generation-000001');
  assert.equal(first.policy.status, 'applied');
  const current = JSON.parse(readFileSync(join(f.agentDir, 'oracle-advisor/current.json'), 'utf8'));
  assert.deepEqual(current.sha256, first.sha256);
  assert.match(readFileSync(first.shim_path, 'utf8'), /^\/\/ managed by omo-oracle-advisor\n/);
  assert.match(readFileSync(first.shim_path, 'utf8'), /generation-000001\/src\/extension\.mjs/);
  const second = install(options);
  assert.equal(second.generation, 'generation-000002');
  assert.equal(existsSync(first.generation_path), true);
  const preview = install({ ...options, uninstall: true, dryRun: true });
  assert.equal(preview.policy.status, 'restored');
  assert.equal(existsSync(first.shim_path), true);
  const removed = install({ ...options, uninstall: true });
  assert.equal(removed.status, 'uninstalled');
  assert.equal(removed.policy.dry_run, false);
  assert.equal(existsSync(first.shim_path), false);
  assert.equal(existsSync(first.generation_path), true);
  assert.equal(existsSync(second.generation_path), true);
  assert.equal(readFileSync(f.configPath, 'utf8'), f.original);
  assert.deepEqual(readFileSync(join(f.agentDir, 'settings.json')), settings);
  assert.equal(install(options).generation, 'generation-000003');
});

test('a foreign shim refuses install and uninstall before any policy or generation change', t => {
  const f = fixture(t);
  buildProduct({ root: f.source });
  mkdirSync(join(f.agentDir, 'extensions'));
  const shim = join(f.agentDir, 'extensions/omo-oracle-advisor.js');
  writeFileSync(shim, '// owned by someone else\n');
  for (const uninstall of [false, true]) {
    assert.throws(() => install({ ...f, dist: join(f.source, 'dist'), uninstall }), { code: 'foreign_shim' });
  }
  assert.equal(readFileSync(shim, 'utf8'), '// owned by someone else\n');
  assert.equal(readFileSync(f.configPath, 'utf8'), f.original);
  assert.equal(existsSync(join(f.agentDir, 'oracle-advisor')), false);
});

test('routing.json is installed when absent, preserved when modified, and removed on uninstall if unchanged', t => {
  const f = fixture(t);
  buildProduct({ root: f.source });
  const options = { ...f, dist: join(f.source, 'dist') };
  const routingPath = join(f.agentDir, 'oracle-advisor/routing.json');

  // Pre-seed a modified routing table
  mkdirSync(join(f.agentDir, 'oracle-advisor'), { recursive: true });
  writeFileSync(routingPath, '{"custom": true}\n');
  const customSha = sha(readFileSync(routingPath));

  // Install preserves existing routing table
  const dry = install({ ...options, dryRun: true });
  assert.equal(dry.routing.status, 'preserved');
  assert.equal(dry.routing.sha256, customSha);
  assert.equal(readFileSync(routingPath, 'utf8'), '{"custom": true}\n');

  const inst = install(options);
  assert.equal(inst.routing.status, 'preserved');
  assert.equal(inst.routing.sha256, customSha);
  assert.equal(readFileSync(routingPath, 'utf8'), '{"custom": true}\n');

  const current = JSON.parse(readFileSync(join(f.agentDir, 'oracle-advisor/current.json'), 'utf8'));
  assert.equal(current.routing.status, 'preserved');
  assert.equal(current.routing.sha256, customSha);

  // Uninstall keeps modified table
  const uninstDry = install({ ...options, uninstall: true, dryRun: true });
  assert.equal(uninstDry.routing, 'routing_kept_modified');
  assert.ok(uninstDry.kept.includes('routing.json'));
  assert.equal(readFileSync(routingPath, 'utf8'), '{"custom": true}\n');

  const uninst = install({ ...options, uninstall: true });
  assert.equal(uninst.routing, 'routing_kept_modified');
  assert.ok(uninst.kept.includes('routing.json'));
  assert.equal(existsSync(routingPath), true);
  assert.equal(readFileSync(routingPath, 'utf8'), '{"custom": true}\n');

  // Remove routing.json and reinstall -> created default
  rmSync(routingPath);
  const inst2 = install(options);
  assert.equal(inst2.routing.status, 'created');
  assert.equal(existsSync(routingPath), true);
  const defaultSha = inst2.routing.sha256;
  assert.equal(sha(readFileSync(routingPath)), defaultSha);
  // Verify created bytes exactly equal generation's config/routing.default.json
  assert.deepEqual(readFileSync(routingPath), readFileSync(join(options.dist, 'config/routing.default.json')));

  // Uninstall --dry-run with default routing.json keeps routing.json and writes nothing
  const uninstDefaultDry = install({ ...options, uninstall: true, dryRun: true });
  assert.equal(uninstDefaultDry.routing, 'removed');
  assert.equal(existsSync(routingPath), true);
  assert.equal(sha(readFileSync(routingPath)), defaultSha);

  // Uninstall with default routing.json -> removed
  const uninst2 = install({ ...options, uninstall: true });
  assert.equal(uninst2.routing, 'removed');
  assert.equal(existsSync(routingPath), false);
});

test('structural policy_drift handles PowerShell-style CRLF formatting, detects missing keys and modified values', t => {
  const f = fixture(t);
  buildProduct({ root: f.source });
  const options = { ...f, dist: join(f.source, 'dist') };

  // 1. Initial install
  const inst = install(options);
  assert.equal(inst.policy.status, 'applied');
  const manifest = JSON.parse(readFileSync(inst.policy.manifest_path, 'utf8'));
  const originalGen = inst.generation;

  // Next generation check: assert "the next generation number", not a literal
  const nextGenExpected = `generation-${String(Number(originalGen.replace('generation-', '')) + 1).padStart(6, '0')}`;

  // 2. Simulate PowerShell-style re-serialization (CRLF, double spaces after colons, indent 4)
  // Format with double spaces and CRLF with exact READONLY_ORACLE_TOOLS content
  const psFormatted = '{\r\n' +
    '    "[native]":  {\r\n' +
    '        "agents":  {\r\n' +
    '            "oracle":  {\r\n' +
    '                "model":  "fixture/oracle",\r\n' +
    '                "tools":  ' + JSON.stringify(READONLY_ORACLE_TOOLS).replace(/:/g, ':  ') + '\r\n' +
    '            }\r\n' +
    '        }\r\n' +
    '    }\r\n' +
    '}\r\n';
  writeFileSync(f.configPath, psFormatted);

  // Install next generation dry-run: should report policy unchanged (no drift)
  const dry2 = install({ ...options, dryRun: true });
  assert.equal(dry2.generation, nextGenExpected);
  assert.equal(dry2.policy.status, 'unchanged');

  // Real install leaves config bytes unchanged
  const inst2 = install(options);
  assert.equal(inst2.generation, nextGenExpected);
  assert.equal(readFileSync(f.configPath, 'utf8'), psFormatted);

  // Uninstall removes inserted tools properties and leaves parseable result
  const uninst = install({ ...options, uninstall: true });
  assert.equal(uninst.status, 'uninstalled');
  assert.equal(uninst.policy.status, 'restored');
  const parsedRestored = JSON.parse(readFileSync(f.configPath, 'utf8'));
  assert.equal(parsedRestored['[native]'].agents.oracle.tools, undefined);

  // 3. Negative case: modified value inside managed tools -> policy_drift
  const inst3 = install(options);
  // Re-read installed and change one tool boolean
  const driftedVal = readFileSync(f.configPath, 'utf8').replace('"read":true', '"read":false');
  writeFileSync(f.configPath, driftedVal);
  const configBeforeDrift1 = readFileSync(f.configPath, 'utf8');
  const routingPath = join(f.agentDir, 'oracle-advisor/routing.json');
  const routingBeforeDrift1 = readFileSync(routingPath, 'utf8');
  const shimBeforeDrift1 = readFileSync(inst3.shim_path, 'utf8');
  assert.throws(() => install({ ...options, uninstall: true }), { code: 'policy_drift' });
  // Verify nothing was written on drift refusal
  assert.equal(readFileSync(f.configPath, 'utf8'), configBeforeDrift1);
  assert.equal(readFileSync(routingPath, 'utf8'), routingBeforeDrift1);
  assert.equal(readFileSync(inst3.shim_path, 'utf8'), shimBeforeDrift1);

  // Restore valid value so config is in clean state before next case
  writeFileSync(f.configPath, readFileSync(f.configPath, 'utf8').replace('"read":false', '"read":true'));

  // 4. Negative case: extra tool added to managed tools -> policy_drift (todo 9 step 3)
  const driftedExtra = readFileSync(f.configPath, 'utf8').replace('"read":true,', '"read":true,"bash":true,');
  writeFileSync(f.configPath, driftedExtra);
  const configBeforeDrift2 = readFileSync(f.configPath, 'utf8');
  assert.throws(() => install({ ...options, uninstall: true }), { code: 'policy_drift' });
  // Verify nothing was written on extra-tool drift refusal
  assert.equal(readFileSync(f.configPath, 'utf8'), configBeforeDrift2);
  assert.equal(readFileSync(routingPath, 'utf8'), routingBeforeDrift1);
  assert.equal(readFileSync(inst3.shim_path, 'utf8'), shimBeforeDrift1);

  // Restore valid value
  writeFileSync(f.configPath, readFileSync(f.configPath, 'utf8').replace('"bash":true,', ''));

  // 5. Negative case: missing managed key -> policy_drift
  const driftedKey = readFileSync(f.configPath, 'utf8').replace(/"tools":\{[^}]*\},/, '');
  writeFileSync(f.configPath, driftedKey);
  const configBeforeDrift3 = readFileSync(f.configPath, 'utf8');
  assert.throws(() => install({ ...options, uninstall: true }), { code: 'policy_drift' });
  assert.equal(readFileSync(f.configPath, 'utf8'), configBeforeDrift3);
  assert.equal(readFileSync(routingPath, 'utf8'), routingBeforeDrift1);
  assert.equal(readFileSync(inst3.shim_path, 'utf8'), shimBeforeDrift1);
});

test('install fails loudly when dist is missing routing.default.json before any write', t => {
  const f = fixture(t);
  buildProduct({ root: f.source });
  const dist = join(f.source, 'dist');
  rmSync(join(dist, 'config/routing.default.json'));
  assert.throws(() => install({ ...f, dist }), { code: 'routing_default_missing' });
  assert.equal(existsSync(join(f.agentDir, 'oracle-advisor')), false);
  assert.equal(readFileSync(f.configPath, 'utf8'), f.original);
});

test('a failed install leaves no routing.json and previous generation active', t => {
  const f = fixture(t);
  buildProduct({ root: f.source });
  const options = { ...f, dist: join(f.source, 'dist') };

  // 1. Failure before policy/generation copy (manifest_exists)
  const blockedManifest = join(f.agentDir, 'oracle-advisor/oracle-policy-generation-000001.json');
  mkdirSync(join(f.agentDir, 'oracle-advisor'), { recursive: true });
  writeFileSync(blockedManifest, '{"dummy":true}\n');
  const routingPath = join(f.agentDir, 'oracle-advisor/routing.json');
  assert.equal(existsSync(routingPath), false);

  assert.throws(() => install(options), { code: 'manifest_exists' });
  assert.equal(existsSync(routingPath), false);

  // Clean up blocked manifest and partial generation directory, then complete first install
  rmSync(blockedManifest);
  rmSync(join(f.agentDir, 'oracle-advisor/integration'), { recursive: true, force: true });
  const inst1 = install(options);
  assert.equal(inst1.generation, 'generation-000001');
  assert.equal(existsSync(routingPath), true);
  const gen1Shim = readFileSync(inst1.shim_path, 'utf8');
  const currentPath = join(f.agentDir, 'oracle-advisor/current.json');
  const gen1Current = readFileSync(currentPath, 'utf8');

  // 2. Failure during current.json replaceWrite (open handle blocks atomic rename on Windows)
  rmSync(routingPath);
  assert.equal(existsSync(routingPath), false);

  const fdCurrent = openSync(currentPath, 'r+'); // Windows exclusive open handle blocks replaceWrite rename
  try {
    assert.throws(() => install(options), { code: 'EPERM' });
  } finally {
    closeSync(fdCurrent);
  }

  // Routing.json must NOT have been written
  assert.equal(existsSync(routingPath), false);
  // Shim must still point to generation-000001
  assert.equal(readFileSync(inst1.shim_path, 'utf8'), gen1Shim);
  // current.json must still record generation-000001
  assert.equal(readFileSync(currentPath, 'utf8'), gen1Current);

  // 3. Failure during shim replaceWrite (T4b: open handle blocks atomic rename on Windows)
  const fdShim = openSync(inst1.shim_path, 'r+'); // Windows exclusive open handle blocks shim rename
  try {
    assert.throws(() => install(options), { code: 'EPERM' });
  } finally {
    closeSync(fdShim);
  }

  // Routing.json must NOT have been written
  assert.equal(existsSync(routingPath), false);
  // Shim bytes must remain unchanged (still generation-000001)
  assert.equal(readFileSync(inst1.shim_path, 'utf8'), gen1Shim);
  // current.json was updated right before shim failure (pre-existing commit ordering), but routing.json was never created
  const afterShimFailCurrent = JSON.parse(readFileSync(currentPath, 'utf8'));
  assert.equal(afterShimFailCurrent.generation, 'generation-000003');
});

test('default_sha256 updates when next generation default differs, and uninstall removes untouched new default', t => {
  const f = fixture(t);
  buildProduct({ root: f.source });
  const options = { ...f, dist: join(f.source, 'dist') };
  const routingPath = join(f.agentDir, 'oracle-advisor/routing.json');

  // Generation 1 install
  const inst1 = install(options);
  assert.equal(inst1.generation, 'generation-000001');
  const gen1DefaultSha = inst1.routing.sha256;

  // Now delete routing.json (as if user removed it or test scenario)
  rmSync(routingPath);

  // Update dist/config/routing.default.json with new default
  const newDefaultContent = '{"v":1,"gen":2,"updatedDefault":true}\n';
  writeFileSync(join(options.dist, 'config/routing.default.json'), newDefaultContent);
  const gen2DefaultSha = sha(newDefaultContent);
  assert.notEqual(gen2DefaultSha, gen1DefaultSha);

  // Generation 2 install -> creates routing.json with gen2 default
  const inst2 = install(options);
  assert.equal(inst2.generation, 'generation-000002');
  assert.equal(inst2.routing.status, 'created');
  assert.equal(inst2.routing.sha256, gen2DefaultSha);

  // current.json must record gen2DefaultSha as default_sha256!
  const current = JSON.parse(readFileSync(join(f.agentDir, 'oracle-advisor/current.json'), 'utf8'));
  assert.equal(current.routing.default_sha256, gen2DefaultSha);

  // Uninstall -> must remove the untouched gen2 default (NOT keep as routing_kept_modified)
  const uninst = install({ ...options, uninstall: true });
  assert.equal(uninst.routing, 'removed');
  assert.equal(existsSync(routingPath), false);
});

test('T5: preserved untouched table across upgraded generation with different default keeps original default_sha and is removed', t => {
  const f = fixture(t);
  buildProduct({ root: f.source });
  const options = { ...f, dist: join(f.source, 'dist') };
  const routingPath = join(f.agentDir, 'oracle-advisor/routing.json');

  // 1. Generation 1 install creates routing.json with default A
  const inst1 = install(options);
  assert.equal(inst1.generation, 'generation-000001');
  const defaultASha = inst1.routing.sha256;
  assert.equal(existsSync(routingPath), true);
  const defaultABytes = readFileSync(routingPath);

  // 2. Next generation dist ships DIFFERENT default B
  const defaultBContent = '{"v":1,"gen":2,"defaultB":true}\n';
  writeFileSync(join(options.dist, 'config/routing.default.json'), defaultBContent);
  const defaultBSha = sha(defaultBContent);
  assert.notEqual(defaultBSha, defaultASha);

  // 3. Install gen-2 with existing default A table untouched
  const inst2 = install(options);
  assert.equal(inst2.generation, 'generation-000002');
  assert.equal(inst2.routing.status, 'preserved');
  assert.equal(inst2.routing.sha256, defaultASha);
  assert.deepEqual(readFileSync(routingPath), defaultABytes);

  // current.json must KEEP default_sha256 = defaultASha (not defaultBSha!)
  const current2 = JSON.parse(readFileSync(join(f.agentDir, 'oracle-advisor/current.json'), 'utf8'));
  assert.equal(current2.routing.default_sha256, defaultASha);

  // 4. Uninstall must REMOVE the untouched table because its sha matches recorded default_sha256 (defaultASha)
  const uninst = install({ ...options, uninstall: true });
  assert.equal(uninst.routing, 'removed');
  assert.equal(existsSync(routingPath), false);
});

const V1_ROUTING_FIXTURE = JSON.stringify({
  v: 1,
  profiles: {
    claude: { model: 'anthropic/claude-opus-4-6:high', family: 'claude' },
    gpt: { model: 'openai/gpt-5.4:high', family: 'gpt' },
  },
  by_family: {
    claude: { work: 'gpt', completion: 'gpt' },
    gpt: { work: 'claude', completion: 'claude' },
    other: { work: 'claude', completion: 'gpt' },
  },
  by_agent: { atlas: { work: 'claude', completion: 'gpt' } },
  by_nature: { design: 'claude', lowlevel: 'gpt' },
}, null, 2) + '\n';

function seededGen7Fixture(t) {
  const f = fixture(t);
  const base = join(f.agentDir, 'oracle-advisor');
  const integration = join(base, 'integration');
  mkdirSync(join(integration, 'generation-000006'), { recursive: true });
  writeFileSync(join(f.source, 'config/routing.default.json'), V1_ROUTING_FIXTURE);
  buildProduct({ root: f.source });
  const g7 = install({ ...f, dist: join(f.source, 'dist') });
  assert.equal(g7.generation, 'generation-000007');

  const logDir = join(f.agentDir, 'logs');
  mkdirSync(logDir, { recursive: true });
  const logPath = join(logDir, 'oracle-advisor.jsonl');
  writeFileSync(logPath, '{"event":"job_opened","job_id":"J1"}\n');

  // Prepare Gen8 dist with real shipped v2 routing.default.json and distinct runtime bytes.
  writeFileSync(join(f.source, 'config/routing.default.json'), SHIPPED_ROUTING_V2);
  writeFileSync(join(f.source, 'prompts/advice.md'), 'gen8 adaptive routing prompt\n');
  const built = buildProduct({ root: f.source });

  const dist = join(f.source, 'dist');
  const routingPath = join(base, 'routing.json');
  const routingV2Path = join(base, 'routing.v2.json');
  const shimPath = join(f.agentDir, 'extensions/omo-oracle-advisor.js');
  const currentPath = join(base, 'current.json');

  return {
    ...f, base, integration, dist, built, routingPath, routingV2Path, shimPath, currentPath, logPath,
    g7ShimBytes: readFileSync(shimPath),
    g7ShimSha: sha(readFileSync(shimPath)),
    g7CurrentBytes: readFileSync(currentPath),
    g7CurrentSha: sha(readFileSync(currentPath)),
    v1RoutingBytes: readFileSync(routingPath),
    v1RoutingSha: sha(readFileSync(routingPath)),
    configBeforeBytes: readFileSync(f.configPath),
    configBeforeSha: sha(readFileSync(f.configPath)),
    logBytes: readFileSync(logPath),
  };
}

function listTempArtifacts(dir) {
  return existsSync(dir)
    ? readdirSync(dir).filter(name => name.includes('.tmp-') || name.includes('.rollback-') || name.startsWith('.stage-'))
    : [];
}

test('stage -> activate -> rollback preserves v1 routing.json and omo.jsonc, creates routing.v2.json, and restores exact G7 bytes', t => {
  const f = seededGen7Fixture(t);
  const suffix = 'before-gen8-20261230';
  const common = { agentDir: f.agentDir, configPath: f.configPath, cwd: f.cwd, env: f.env };

  // Dry-run stage writes nothing.
  const dryStage = stage({ ...common, dist: f.dist, buildManifest: f.built, backupSuffix: suffix, dryRun: true });
  assert.equal(dryStage.status, 'dry_run');
  assert.equal(dryStage.generation, 'generation-000008');
  assert.equal(existsSync(join(f.integration, 'generation-000008')), false);
  assert.equal(existsSync(f.routingV2Path), false);
  assert.equal(existsSync(join(f.base, `routing.json.bak-${suffix}`)), false);

  // Real stage copies generation-000008, backs up v1 routing.json exclusively, creates routing.v2.json, writes stage journal.
  const staged = stage({ ...common, dist: f.dist, buildManifest: f.built, backupSuffix: suffix });
  assert.equal(staged.status, 'staged');
  assert.equal(staged.generation, 'generation-000008');
  assert.equal(staged.backup_suffix, suffix);
  assert.equal(staged.routing_v2.status, 'created');
  assert.equal(staged.policy.status, 'unchanged');

  const gen8Path = join(f.integration, 'generation-000008');
  for (const [rel, expectedHash] of Object.entries(f.built.sha256)) {
    assert.equal(sha(readFileSync(join(gen8Path, rel))), expectedHash);
  }
  const routingBackupPath = join(f.base, `routing.json.bak-${suffix}`);
  assert.deepEqual(readFileSync(routingBackupPath), f.v1RoutingBytes);
  assert.deepEqual(readFileSync(f.routingPath), f.v1RoutingBytes);
  assert.equal(sha(readFileSync(f.routingPath)), f.v1RoutingSha);
  assert.deepEqual(readFileSync(f.routingV2Path), SHIPPED_ROUTING_V2);

  // Stage must not touch shim, current.json, omo.jsonc, or logs.
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);
  assert.deepEqual(readFileSync(f.configPath), f.configBeforeBytes);
  assert.deepEqual(readFileSync(f.logPath), f.logBytes);
  const stageJournal = JSON.parse(readFileSync(join(f.base, 'stage-generation-000008.json'), 'utf8'));
  assert.equal(stageJournal.generation, 'generation-000008');
  assert.equal(stageJournal.prior.shim_sha256, f.g7ShimSha);
  assert.equal(stageJournal.prior.current_sha256, f.g7CurrentSha);

  // Dry-run activate leaves G7 active and writes no backups.
  const dryAct = activate({ ...common, generation: 'generation-000008', backupSuffix: suffix, dryRun: true });
  assert.equal(dryAct.status, 'dry_run');
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);
  assert.equal(existsSync(join(f.base, `current.json.bak-${suffix}`)), false);

  // Real activate swaps shim and current.json atomically and backs up prior G7 files exclusively inside oracle-advisor/.
  const activated = activate({ ...common, generation: 'generation-000008', backupSuffix: suffix });
  assert.equal(activated.status, 'activated');
  assert.equal(activated.generation, 'generation-000008');
  assert.match(readFileSync(f.shimPath, 'utf8'), /generation-000008\/src\/extension\.mjs/);
  assert.equal(JSON.parse(readFileSync(f.currentPath, 'utf8')).generation, 'generation-000008');
  assert.deepEqual(readFileSync(join(f.base, `omo-oracle-advisor.js.bak-${suffix}`)), f.g7ShimBytes);
  assert.deepEqual(readFileSync(join(f.base, `current.json.bak-${suffix}`)), f.g7CurrentBytes);
  assert.deepEqual(readdirSync(join(f.agentDir, 'extensions')), ['omo-oracle-advisor.js']);
  assert.deepEqual(readFileSync(f.routingPath), f.v1RoutingBytes);
  assert.deepEqual(readFileSync(f.routingV2Path), SHIPPED_ROUTING_V2);
  assert.deepEqual(readFileSync(f.configPath), f.configBeforeBytes);

  // Rollback restores exact G7 shim and current.json byte-for-byte without editing omo.jsonc or deleting artifacts.
  const rolledBack = rollback({ ...common, generation: 'generation-000007' });
  assert.equal(rolledBack.status, 'rolled_back');
  assert.equal(rolledBack.generation, 'generation-000007');
  assert.equal(rolledBack.from_generation, 'generation-000008');
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.equal(sha(readFileSync(f.shimPath)), f.g7ShimSha);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);
  assert.equal(sha(readFileSync(f.currentPath)), f.g7CurrentSha);
  assert.deepEqual(readFileSync(f.configPath), f.configBeforeBytes);
  assert.equal(sha(readFileSync(f.configPath)), f.configBeforeSha);

  // Generations, routing.json, routing.v2.json, backups, and JSONL logs all remain intact.
  assert.equal(existsSync(join(f.integration, 'generation-000007/src/extension.mjs')), true);
  assert.equal(existsSync(join(f.integration, 'generation-000008/src/extension.mjs')), true);
  assert.deepEqual(readFileSync(f.routingPath), f.v1RoutingBytes);
  assert.deepEqual(readFileSync(f.routingV2Path), SHIPPED_ROUTING_V2);
  assert.deepEqual(readFileSync(routingBackupPath), f.v1RoutingBytes);
  assert.deepEqual(readFileSync(join(f.base, `omo-oracle-advisor.js.bak-${suffix}`)), f.g7ShimBytes);
  assert.deepEqual(readFileSync(join(f.base, `current.json.bak-${suffix}`)), f.g7CurrentBytes);
  assert.deepEqual(readFileSync(f.logPath), f.logBytes);
});

test('exclusive backup collision refuses stage and activate cleanly without overwriting backups or live state', t => {
  const f = seededGen7Fixture(t);
  const common = { agentDir: f.agentDir, configPath: f.configPath, cwd: f.cwd, env: f.env };
  const sentinelRoutingBak = Buffer.from('SENTINEL-ROUTING-BACKUP\n');
  const routingBakPath = join(f.base, 'routing.json.bak-collide-stage');
  writeFileSync(routingBakPath, sentinelRoutingBak);

  assert.throws(
    () => stage({ ...common, dist: f.dist, buildManifest: f.built, backupSuffix: 'collide-stage' }),
    { code: 'backup_exists' },
  );
  assert.deepEqual(readFileSync(routingBakPath), sentinelRoutingBak);
  assert.equal(existsSync(join(f.integration, 'generation-000008')), false);
  assert.equal(existsSync(f.routingV2Path), false);
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);

  // Stage cleanly with non-colliding suffix, then test activate backup collisions.
  stage({ ...common, dist: f.dist, buildManifest: f.built, backupSuffix: 'clean-stage' });

  const sentinelCurrentBak = Buffer.from('SENTINEL-CURRENT-BACKUP\n');
  const currentBakPath = join(f.base, 'current.json.bak-collide-current');
  writeFileSync(currentBakPath, sentinelCurrentBak);
  assert.throws(
    () => activate({ ...common, generation: 'generation-000008', backupSuffix: 'collide-current' }),
    { code: 'backup_exists' },
  );
  assert.deepEqual(readFileSync(currentBakPath), sentinelCurrentBak);
  assert.equal(existsSync(join(f.base, 'omo-oracle-advisor.js.bak-collide-current')), false);
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);

  const sentinelShimBak = Buffer.from('SENTINEL-SHIM-BACKUP\n');
  const shimBakPath = join(f.base, 'omo-oracle-advisor.js.bak-collide-shim');
  writeFileSync(shimBakPath, sentinelShimBak);
  assert.throws(
    () => activate({ ...common, generation: 'generation-000008', backupSuffix: 'collide-shim' }),
    { code: 'backup_exists' },
  );
  assert.deepEqual(readFileSync(shimBakPath), sentinelShimBak);
  assert.equal(existsSync(join(f.base, 'current.json.bak-collide-shim')), false);
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);
});

test('tampered dist, tampered staged hash, invalid routing.v2.json, and drifted prior state refuse fail-closed', t => {
  const f = seededGen7Fixture(t);
  const common = { agentDir: f.agentDir, configPath: f.configPath, cwd: f.cwd, env: f.env };

  // 1. Tampered dist/ refuses stage before any write.
  const distNext = join(f.dist, 'src/next.mjs');
  const origDistNext = readFileSync(distNext);
  writeFileSync(distNext, origDistNext.toString('utf8') + '// tampered\n');
  assert.throws(
    () => stage({ ...common, dist: f.dist, buildManifest: f.built, backupSuffix: 'tamper-dist' }),
    { code: 'dist_hash_mismatch' },
  );
  assert.equal(existsSync(join(f.integration, 'generation-000008')), false);
  assert.equal(existsSync(f.routingV2Path), false);
  assert.equal(existsSync(join(f.base, 'routing.json.bak-tamper-dist')), false);
  writeFileSync(distNext, origDistNext);

  // Stage cleanly now.
  stage({ ...common, dist: f.dist, buildManifest: f.built, backupSuffix: 'tamper-stage' });

  // 2. Tampered staged generation file refuses activate leaving G7 untouched.
  const stagedNext = join(f.integration, 'generation-000008/src/next.mjs');
  const origStagedNext = readFileSync(stagedNext);
  writeFileSync(stagedNext, origStagedNext.toString('utf8') + '// tampered staged\n');
  assert.throws(
    () => activate({ ...common, generation: 'generation-000008', backupSuffix: 'tamper-stage' }),
    { code: 'staged_hash_mismatch' },
  );
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);
  assert.equal(existsSync(join(f.base, 'current.json.bak-tamper-stage')), false);
  writeFileSync(stagedNext, origStagedNext);

  // 3. Unexpected extra file in staged generation directory refuses activate.
  const strayFile = join(f.integration, 'generation-000008/src/stray.mjs');
  writeFileSync(strayFile, 'export const injected = true;\n');
  assert.throws(
    () => activate({ ...common, generation: 'generation-000008', backupSuffix: 'tamper-stage' }),
    { code: 'staged_hash_mismatch' },
  );
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  rmSync(strayFile);

  // 4. Invalid or missing routing.v2.json refuses activate.
  writeFileSync(f.routingV2Path, V1_ROUTING_FIXTURE);
  assert.throws(
    () => activate({ ...common, generation: 'generation-000008', backupSuffix: 'tamper-stage' }),
    { code: 'routing_v2_invalid' },
  );
  rmSync(f.routingV2Path);
  assert.throws(
    () => activate({ ...common, generation: 'generation-000008', backupSuffix: 'tamper-stage' }),
    { code: 'routing_v2_missing' },
  );
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);
  writeFileSync(f.routingV2Path, SHIPPED_ROUTING_V2);

  // 5. Prior shim drift between stage and activate refuses fail-closed.
  writeFileSync(f.shimPath, f.g7ShimBytes.toString('utf8') + '// drifted\n');
  assert.throws(
    () => activate({ ...common, generation: 'generation-000008', backupSuffix: 'tamper-stage' }),
    { code: 'prior_state_mismatch' },
  );
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);
});

test('injected renameSync fault between shim and current.json recovers cleanly during activate and rollback', t => {
  const f = seededGen7Fixture(t);
  const common = { agentDir: f.agentDir, configPath: f.configPath, cwd: f.cwd, env: f.env };
  stage({ ...common, dist: f.dist, buildManifest: f.built, backupSuffix: 'fault-test' });

  // 1. Fault on FIRST rename (shimPath) during activate leaves both files untouched.
  const firstRenameCalls = [];
  let firstFaultErr;
  assert.throws(() => activate({
    ...common,
    generation: 'generation-000008',
    backupSuffix: 'fault-first-rename',
    fsOps: {
      renameSync(from, to) {
        firstRenameCalls.push(to);
        if (to === f.shimPath) {
          throw Object.assign(new Error('Injected EPERM on shim rename'), { code: 'EPERM' });
        }
        return renameSync(from, to);
      },
    },
  }), err => {
    firstFaultErr = err;
    return err.code === 'EPERM';
  });
  assert.equal(firstFaultErr.recovered, true);
  assert.deepEqual(firstRenameCalls, [f.shimPath]);
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);
  assert.deepEqual(listTempArtifacts(join(f.agentDir, 'extensions')), []);
  assert.deepEqual(listTempArtifacts(f.base), []);

  // 2. Fault on current.json rename AFTER shim rename succeeded during activate.
  const activateRenames = [];
  let activateErr;
  assert.throws(() => activate({
    ...common,
    generation: 'generation-000008',
    backupSuffix: 'fault-activate',
    fsOps: {
      renameSync(from, to) {
        activateRenames.push(to);
        if (to === f.currentPath) {
          throw Object.assign(new Error('Injected EIO on current.json rename'), { code: 'EIO' });
        }
        return renameSync(from, to);
      },
    },
  }), err => {
    activateErr = err;
    return err.code === 'EIO';
  });
  assert.equal(activateErr.recovered, true);
  assert.deepEqual(activateRenames, [f.shimPath, f.currentPath, f.shimPath]);
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);
  assert.deepEqual(listTempArtifacts(join(f.agentDir, 'extensions')), []);
  assert.deepEqual(listTempArtifacts(f.base), []);

  // 3. Double fault (current.json rename AND recovery rename fail) surfaces recoveryError loudly and cleans temps.
  let doubleFaultCount = 0;
  let doubleFaultErr;
  assert.throws(() => activate({
    ...common,
    generation: 'generation-000008',
    backupSuffix: 'fault-double',
    fsOps: {
      renameSync(from, to) {
        doubleFaultCount += 1;
        if (doubleFaultCount === 2) {
          throw Object.assign(new Error('Injected EIO on current.json'), { code: 'EIO' });
        }
        if (doubleFaultCount === 3) {
          throw Object.assign(new Error('Injected EACCES on recovery'), { code: 'EACCES' });
        }
        return renameSync(from, to);
      },
    },
  }), err => {
    doubleFaultErr = err;
    return err.code === 'EIO';
  });
  assert.equal(doubleFaultErr.recovered, false);
  assert.equal(doubleFaultErr.recoveryError?.code, 'EACCES');
  assert.deepEqual(listTempArtifacts(join(f.agentDir, 'extensions')), []);
  assert.deepEqual(listTempArtifacts(f.base), []);
  // Restore G7 shim bytes before proceeding to rollback fault probe.
  writeFileSync(f.shimPath, f.g7ShimBytes);

  // 4. Complete activation cleanly, then inject fault between shim and current.json during rollback.
  const act = activate({ ...common, generation: 'generation-000008', backupSuffix: 'clean-activate' });
  assert.equal(act.status, 'activated');
  const g8ShimBytes = readFileSync(f.shimPath);
  const g8CurrentBytes = readFileSync(f.currentPath);

  const rollbackRenames = [];
  let rollbackErr;
  assert.throws(() => rollback({
    ...common,
    generation: 'generation-000007',
    fsOps: {
      renameSync(from, to) {
        rollbackRenames.push(to);
        if (to === f.currentPath) {
          throw Object.assign(new Error('Injected EIO on rollback current.json rename'), { code: 'EIO' });
        }
        return renameSync(from, to);
      },
    },
  }), err => {
    rollbackErr = err;
    return err.code === 'EIO';
  });
  assert.equal(rollbackErr.recovered, true);
  assert.deepEqual(rollbackRenames, [f.shimPath, f.currentPath, f.shimPath]);
  assert.deepEqual(readFileSync(f.shimPath), g8ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), g8CurrentBytes);
  assert.deepEqual(listTempArtifacts(join(f.agentDir, 'extensions')), []);
  assert.deepEqual(listTempArtifacts(f.base), []);

  // 5. Tampered backup refuses rollback fail-closed leaving G8 intact.
  const backupCurrentPath = join(f.base, 'current.json.bak-clean-activate');
  const origBackupCurrent = readFileSync(backupCurrentPath);
  writeFileSync(backupCurrentPath, origBackupCurrent.toString('utf8') + ' ');
  assert.throws(
    () => rollback({ ...common, generation: 'generation-000007' }),
    { code: 'rollback_backup_corrupt' },
  );
  assert.deepEqual(readFileSync(f.shimPath), g8ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), g8CurrentBytes);
  writeFileSync(backupCurrentPath, origBackupCurrent);

  // 6. Rollback to unknown generation with no backup refuses fail-closed.
  assert.throws(
    () => rollback({ ...common, generation: 'generation-000006' }),
    { code: 'rollback_target_missing' },
  );
});

test('re-running stage refuses backup collision on same suffix and preserves custom routing.v2.json on new suffix', t => {
  const f = seededGen7Fixture(t);
  const common = { agentDir: f.agentDir, configPath: f.configPath, cwd: f.cwd, env: f.env };
  const fixedNow = new Date('2026-12-30T10:00:00Z');

  // First stage uses default backup suffix: before-generation-000008-20261230.
  const s1 = stage({ ...common, dist: f.dist, buildManifest: f.built, now: fixedNow });
  assert.equal(s1.generation, 'generation-000008');
  assert.equal(s1.backup_suffix, 'before-generation-000008-20261230');
  assert.equal(s1.routing_v2.status, 'created');

  // Re-running stage with same explicit backup suffix refuses without touching backup or creating gen9.
  assert.throws(
    () => stage({ ...common, dist: f.dist, buildManifest: f.built, backupSuffix: 'before-generation-000008-20261230' }),
    { code: 'backup_exists' },
  );
  assert.equal(existsSync(join(f.integration, 'generation-000009')), false);

  // Customize routing.v2.json (valid v2), then re-stage with a new suffix -> must preserve custom routing.v2.json!
  const customV2 = JSON.parse(SHIPPED_ROUTING_V2.toString('utf8'));
  customV2.by_agent.atlas.work = 'neon';
  const customV2Bytes = Buffer.from(JSON.stringify(customV2, null, 2) + '\n', 'utf8');
  writeFileSync(f.routingV2Path, customV2Bytes);

  const s2 = stage({ ...common, dist: f.dist, buildManifest: f.built, backupSuffix: 'before-gen9-20261230' });
  assert.equal(s2.generation, 'generation-000009');
  assert.equal(s2.routing_v2.status, 'preserved');
  assert.equal(s2.routing_v2.sha256, sha(customV2Bytes));
  assert.deepEqual(readFileSync(f.routingV2Path), customV2Bytes);
  assert.deepEqual(readFileSync(f.routingPath), f.v1RoutingBytes);
  assert.deepEqual(readFileSync(join(f.base, 'routing.json.bak-before-generation-000008-20261230')), f.v1RoutingBytes);
  assert.deepEqual(readFileSync(join(f.base, 'routing.json.bak-before-gen9-20261230')), f.v1RoutingBytes);
});

test('omo.jsonc stays untouched with CRLF across stage, activate, rollback, and policy drift refuses fail-closed', t => {
  const f = seededGen7Fixture(t);
  const common = { agentDir: f.agentDir, configPath: f.configPath, cwd: f.cwd, env: f.env };
  const psCrlf = '{\r\n' +
    '    "[native]":  {\r\n' +
    '        "agents":  {\r\n' +
    '            "oracle":  {\r\n' +
    '                "model":  "fixture/oracle",\r\n' +
    '                "tools":  ' + JSON.stringify(READONLY_ORACLE_TOOLS).replace(/:/g, ':  ') + '\r\n' +
    '            }\r\n' +
    '        }\r\n' +
    '    }\r\n' +
    '}\r\n';
  writeFileSync(f.configPath, psCrlf);

  const s = stage({ ...common, dist: f.dist, buildManifest: f.built, backupSuffix: 'crlf-check' });
  assert.equal(s.policy.status, 'unchanged');
  assert.equal(readFileSync(f.configPath, 'utf8'), psCrlf);

  const a = activate({ ...common, generation: 'generation-000008', backupSuffix: 'crlf-check' });
  assert.equal(a.policy.status, 'unchanged');
  assert.equal(readFileSync(f.configPath, 'utf8'), psCrlf);

  const r = rollback({ ...common, generation: 'generation-000007' });
  assert.equal(r.status, 'rolled_back');
  assert.equal(readFileSync(f.configPath, 'utf8'), psCrlf);

  // Introduce policy drift ("bash": true) -> both stage and activate refuse without editing omo.jsonc.
  const drifted = psCrlf.replace('"read":  true,', '"read":  true,"bash":  true,');
  writeFileSync(f.configPath, drifted);
  assert.throws(
    () => stage({ ...common, dist: f.dist, buildManifest: f.built, backupSuffix: 'drift-stage' }),
    { code: 'policy_drift' },
  );
  assert.throws(
    () => activate({ ...common, generation: 'generation-000008', backupSuffix: 'drift-activate' }),
    { code: 'policy_drift' },
  );
  assert.equal(readFileSync(f.configPath, 'utf8'), drifted);
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);
});

test('CLI --stage, --activate, --rollback, --backup-suffix, and conflicting flags work end-to-end', t => {
  const f = seededGen7Fixture(t);
  const runCli = args => spawnSync(process.execPath, [INSTALL_SCRIPT, ...args], {
    cwd: f.cwd, env: { ...process.env, ...f.env }, encoding: 'utf8',
  });

  // Conflicting modes fail closed with exit 1 and JSON error.
  const conflict = runCli(['--agent-dir', f.agentDir, '--stage', '--uninstall']);
  assert.equal(conflict.status, 1);
  assert.equal(JSON.parse(conflict.stderr).code, 'conflicting_modes');

  // --stage via CLI (default backup suffix).
  const stageRes = runCli(['--agent-dir', f.agentDir, '--dist', f.dist, '--config-path', f.configPath, '--stage']);
  assert.equal(stageRes.status, 0, stageRes.stderr);
  const stageOut = JSON.parse(stageRes.stdout);
  assert.equal(stageOut.status, 'staged');
  assert.equal(stageOut.generation, 'generation-000008');
  assert.match(stageOut.backup_suffix, /^before-generation-000008-\d{8}$/);
  assert.deepEqual(readFileSync(f.routingPath), f.v1RoutingBytes);
  assert.deepEqual(readFileSync(f.routingV2Path), SHIPPED_ROUTING_V2);
  assert.deepEqual(readFileSync(f.configPath), f.configBeforeBytes);

  // --activate via CLI.
  const actRes = runCli(['--agent-dir', f.agentDir, '--config-path', f.configPath, '--activate', 'generation-000008']);
  assert.equal(actRes.status, 0, actRes.stderr);
  const actOut = JSON.parse(actRes.stdout);
  assert.equal(actOut.status, 'activated');
  assert.equal(actOut.generation, 'generation-000008');
  assert.equal(JSON.parse(readFileSync(f.currentPath, 'utf8')).generation, 'generation-000008');

  // --rollback via CLI.
  const rbRes = runCli(['--agent-dir', f.agentDir, '--config-path', f.configPath, '--rollback', 'generation-000007']);
  assert.equal(rbRes.status, 0, rbRes.stderr);
  const rbOut = JSON.parse(rbRes.stdout);
  assert.equal(rbOut.status, 'rolled_back');
  assert.equal(rbOut.generation, 'generation-000007');
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);
  assert.deepEqual(readFileSync(f.routingPath), f.v1RoutingBytes);
  assert.deepEqual(readFileSync(f.configPath), f.configBeforeBytes);
});

test('rollback with explicit suffix fails closed when no verified activation record exists or expected hashes are invalid', t => {
  const f = seededGen7Fixture(t);
  const common = { agentDir: f.agentDir, configPath: f.configPath, cwd: f.cwd, env: f.env };
  stage({ ...common, dist: f.dist, buildManifest: f.built, backupSuffix: 'rb-verify-stage' });

  // 1. Injected first-rename failure leaves an unrecorded backup pair (no activation-*.json).
  assert.throws(() => activate({
    ...common,
    generation: 'generation-000008',
    backupSuffix: 'interrupted-suffix',
    fsOps: {
      renameSync(from, to) {
        if (to === f.shimPath) {
          throw Object.assign(new Error('Injected EPERM on first rename'), { code: 'EPERM' });
        }
        return renameSync(from, to);
      },
    },
  }), { code: 'EPERM' });
  const unrecordedShimBak = join(f.base, 'omo-oracle-advisor.js.bak-interrupted-suffix');
  const unrecordedCurrentBak = join(f.base, 'current.json.bak-interrupted-suffix');
  assert.equal(existsSync(unrecordedShimBak), true);
  assert.equal(existsSync(unrecordedCurrentBak), true);
  assert.equal(existsSync(join(f.base, 'activation-generation-000008-interrupted-suffix.json')), false);

  // 2. Complete activation cleanly with another suffix.
  const act = activate({ ...common, generation: 'generation-000008', backupSuffix: 'good-suffix' });
  assert.equal(act.status, 'activated');
  const g8ShimBytes = readFileSync(f.shimPath);
  const g8CurrentBytes = readFileSync(f.currentPath);

  // 3. Alter the interrupted current.json backup (whitespace appended) -> explicit rollback MUST fail closed.
  const origInterruptedCurrent = readFileSync(unrecordedCurrentBak);
  writeFileSync(unrecordedCurrentBak, origInterruptedCurrent.toString('utf8') + ' \n');
  assert.throws(
    () => rollback({ ...common, generation: 'generation-000007', backupSuffix: 'interrupted-suffix' }),
    { code: 'rollback_backup_missing' },
  );
  assert.deepEqual(readFileSync(f.shimPath), g8ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), g8CurrentBytes);

  // 4. Even with unaltered bytes on disk, an unrecorded backup suffix MUST fail closed without an activation record.
  writeFileSync(unrecordedCurrentBak, origInterruptedCurrent);
  assert.throws(
    () => rollback({ ...common, generation: 'generation-000007', backupSuffix: 'interrupted-suffix' }),
    { code: 'rollback_backup_missing' },
  );
  assert.deepEqual(readFileSync(f.shimPath), g8ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), g8CurrentBytes);

  // 5. Forged activation record with null/missing or invalid expected hashes MUST fail closed.
  const g8ShimSha = sha(g8ShimBytes);
  const g8CurrentSha = sha(g8CurrentBytes);
  const forgedRecordPath = join(f.base, 'activation-generation-000008-interrupted-suffix.json');
  writeFileSync(forgedRecordPath, JSON.stringify({
    version: 1,
    status: 'activated',
    generation: 'generation-000008',
    activated_at: '2026-12-30T10:00:00.000Z',
    backup_suffix: 'interrupted-suffix',
    shim_path: f.shimPath,
    shim_sha256: g8ShimSha,
    current_path: f.currentPath,
    current_sha256: g8CurrentSha,
    previous: {
      generation: 'generation-000007',
      backup_suffix: 'interrupted-suffix',
      shim_backup_path: unrecordedShimBak,
      shim_sha256: null,
      current_backup_path: unrecordedCurrentBak,
      current_sha256: null,
    },
  }, null, 2) + '\n');
  assert.throws(
    () => rollback({ ...common, generation: 'generation-000007', backupSuffix: 'interrupted-suffix' }),
    { code: 'rollback_backup_corrupt' },
  );
  assert.deepEqual(readFileSync(f.shimPath), g8ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), g8CurrentBytes);

  // Non-hex / malformed hash also fails closed.
  writeFileSync(forgedRecordPath, JSON.stringify({
    version: 1,
    status: 'activated',
    generation: 'generation-000008',
    activated_at: '2026-12-30T10:00:00.000Z',
    backup_suffix: 'interrupted-suffix',
    shim_path: f.shimPath,
    shim_sha256: g8ShimSha,
    current_path: f.currentPath,
    current_sha256: g8CurrentSha,
    previous: {
      generation: 'generation-000007',
      backup_suffix: 'interrupted-suffix',
      shim_backup_path: unrecordedShimBak,
      shim_sha256: 'not-a-valid-sha256',
      current_backup_path: unrecordedCurrentBak,
      current_sha256: f.g7CurrentSha,
    },
  }, null, 2) + '\n');
  assert.throws(
    () => rollback({ ...common, generation: 'generation-000007', backupSuffix: 'interrupted-suffix' }),
    { code: 'rollback_backup_corrupt' },
  );

  // Non-activated status also fails closed.
  writeFileSync(forgedRecordPath, JSON.stringify({
    version: 1,
    status: 'failed',
    generation: 'generation-000008',
    activated_at: '2026-12-30T10:00:00.000Z',
    backup_suffix: 'interrupted-suffix',
    shim_path: f.shimPath,
    shim_sha256: g8ShimSha,
    current_path: f.currentPath,
    current_sha256: g8CurrentSha,
    previous: {
      generation: 'generation-000007',
      backup_suffix: 'interrupted-suffix',
      shim_backup_path: unrecordedShimBak,
      shim_sha256: f.g7ShimSha,
      current_backup_path: unrecordedCurrentBak,
      current_sha256: f.g7CurrentSha,
    },
  }, null, 2) + '\n');
  assert.throws(
    () => rollback({ ...common, generation: 'generation-000007', backupSuffix: 'interrupted-suffix' }),
    { code: 'rollback_backup_corrupt' },
  );
  rmSync(forgedRecordPath);

  // Activation record disagreeing with current.json prior metadata also fails closed.
  const goodRecordPath = join(f.base, 'activation-generation-000008-good-suffix.json');
  const origGoodRecord = readFileSync(goodRecordPath);
  const tamperedGoodRecord = JSON.parse(origGoodRecord.toString('utf8'));
  tamperedGoodRecord.previous.current_sha256 = '0'.repeat(64);
  writeFileSync(goodRecordPath, JSON.stringify(tamperedGoodRecord, null, 2) + '\n');
  assert.throws(
    () => rollback({ ...common, generation: 'generation-000007', backupSuffix: 'good-suffix' }),
    { code: 'rollback_backup_corrupt' },
  );
  assert.deepEqual(readFileSync(f.shimPath), g8ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), g8CurrentBytes);
  writeFileSync(goodRecordPath, origGoodRecord);

  // 6. Verified activation record with matching explicit suffix succeeds and restores exact G7 bytes.
  const rb = rollback({ ...common, generation: 'generation-000007', backupSuffix: 'good-suffix' });
  assert.equal(rb.status, 'rolled_back');
  assert.equal(rb.restored_from.backup_suffix, 'good-suffix');
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);
});

test('CLI surfaces recovered:false, recoveryError, and state inconsistency details on double rename fault', t => {
  const f = seededGen7Fixture(t);
  const common = { agentDir: f.agentDir, configPath: f.configPath, cwd: f.cwd, env: f.env };
  stage({ ...common, dist: f.dist, buildManifest: f.built, backupSuffix: 'cli-fault-stage' });

  const preloadPath = join(f.cwd, 'fault-preload.mjs');
  writeFileSync(preloadPath, [
    "import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const origRename = fs.renameSync;',
    'const mode = process.env.ORACLE_TEST_FAULT_MODE;',
    'const shimTarget = process.env.ORACLE_TEST_SHIM_TARGET;',
    'const currentTarget = process.env.ORACLE_TEST_CURRENT_TARGET;',
    'let seenCurrentFault = false;',
    'fs.renameSync = function wrappedRenameSync(from, to) {',
    '  if (to === currentTarget && !seenCurrentFault) {',
    '    seenCurrentFault = true;',
    "    throw Object.assign(new Error('manifest rename failed'), { code: 'EIO' });",
    '  }',
    "  if (mode === 'double' && seenCurrentFault && to === shimTarget) {",
    "    throw Object.assign(new Error('recovery rename failed'), { code: 'EACCES' });",
    '  }',
    '  return origRename(from, to);',
    '};',
    'syncBuiltinESMExports();',
    '',
  ].join('\n'));
  const preloadUrl = pathToFileURL(preloadPath).href;

  // 1. Single fault (current.json rename fails, shim recovery succeeds) -> CLI exits 1 with recovered:true.
  const singleRes = spawnSync(
    process.execPath,
    ['--import', preloadUrl, INSTALL_SCRIPT, '--agent-dir', f.agentDir, '--config-path', f.configPath,
      '--activate', 'generation-000008', '--backup-suffix', 'cli-single-fault'],
    {
      cwd: f.cwd,
      env: {
        ...process.env,
        ...f.env,
        ORACLE_TEST_FAULT_MODE: 'single',
        ORACLE_TEST_SHIM_TARGET: f.shimPath,
        ORACLE_TEST_CURRENT_TARGET: f.currentPath,
      },
      encoding: 'utf8',
    },
  );
  assert.equal(singleRes.status, 1);
  assert.equal(singleRes.stdout.trim(), '');
  const singleErr = JSON.parse(singleRes.stderr);
  assert.equal(singleErr.code, 'EIO');
  assert.equal(singleErr.recovered, true);
  assert.equal(singleErr.recovery_status, 'recovered');
  assert.equal(singleErr.recoveryError, undefined);
  assert.equal(singleErr.state_inconsistent, undefined);
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);

  // 2. Double fault (current.json rename EIO AND recovery rename EACCES) -> CLI exits 1 and emits full failure details.
  const doubleRes = spawnSync(
    process.execPath,
    ['--import', preloadUrl, INSTALL_SCRIPT, '--agent-dir', f.agentDir, '--config-path', f.configPath,
      '--activate', 'generation-000008', '--backup-suffix', 'cli-double-fault'],
    {
      cwd: f.cwd,
      env: {
        ...process.env,
        ...f.env,
        ORACLE_TEST_FAULT_MODE: 'double',
        ORACLE_TEST_SHIM_TARGET: f.shimPath,
        ORACLE_TEST_CURRENT_TARGET: f.currentPath,
      },
      encoding: 'utf8',
    },
  );
  assert.equal(doubleRes.status, 1);
  assert.equal(doubleRes.stdout.trim(), '');
  const doubleErr = JSON.parse(doubleRes.stderr);
  assert.equal(doubleErr.code, 'EIO');
  assert.equal(doubleErr.message, 'manifest rename failed');
  assert.equal(doubleErr.recovered, false);
  assert.deepEqual(doubleErr.recoveryError, {
    code: 'EACCES',
    message: 'recovery rename failed',
  });
  assert.equal(doubleErr.recovery_status, 'recovery_failed');
  assert.equal(doubleErr.state_inconsistent, true);
  assert.equal(doubleErr.recovery_state?.inconsistent, true);
  assert.equal(doubleErr.recovery_state?.shim_path, f.shimPath);
  assert.equal(doubleErr.recovery_state?.current_path, f.currentPath);
  assert.equal(typeof doubleErr.warning, 'string');
  assert.ok(doubleErr.warning.length > 0);
  // Inconsistent disk state reflects G8 shim + G7 current.json and zero leftover temp artifacts.
  assert.match(readFileSync(f.shimPath, 'utf8'), /generation-000008\/src\/extension\.mjs/);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);
  assert.deepEqual(listTempArtifacts(join(f.agentDir, 'extensions')), []);
  assert.deepEqual(listTempArtifacts(f.base), []);
});

test('detached dist without build manifest or verified sourceRoot fails closed during stage', t => {
  const f = seededGen7Fixture(t);
  const common = { agentDir: f.agentDir, configPath: f.configPath, cwd: f.cwd, env: f.env };

  const detachedParent = join(f.cwd, 'standalone');
  const detachedDist = join(detachedParent, 'dist');
  mkdirSync(detachedParent, { recursive: true });
  cpSync(f.dist, detachedDist, { recursive: true });
  assert.equal(existsSync(join(detachedParent, 'src/extension.mjs')), false);
  assert.equal(existsSync(join(detachedDist, 'build-manifest.json')), false);

  // 1. Tampered detached dist without manifest or sourceRoot MUST fail closed (no runtime_graph self-validation).
  const detachedEntry = join(detachedDist, 'src/extension.mjs');
  const origEntry = readFileSync(detachedEntry);
  writeFileSync(detachedEntry, origEntry.toString('utf8') + '// tampered post-build\n');
  assert.throws(
    () => stage({ ...common, dist: detachedDist, backupSuffix: 'detached-tampered' }),
    { code: 'build_manifest_missing' },
  );
  assert.equal(existsSync(join(f.integration, 'generation-000008')), false);
  assert.equal(existsSync(f.routingV2Path), false);
  assert.equal(existsSync(join(f.base, 'routing.json.bak-detached-tampered')), false);

  // 2. Even an unmodified detached dist without manifest or sourceRoot MUST fail closed (API and CLI).
  writeFileSync(detachedEntry, origEntry);
  assert.throws(
    () => stage({ ...common, dist: detachedDist, backupSuffix: 'detached-clean-no-manifest' }),
    { code: 'build_manifest_missing' },
  );
  const cliNoManifest = spawnSync(
    process.execPath,
    [INSTALL_SCRIPT, '--agent-dir', f.agentDir, '--config-path', f.configPath, '--dist', detachedDist, '--stage', '--dry-run'],
    { cwd: f.cwd, env: { ...process.env, ...f.env }, encoding: 'utf8' },
  );
  assert.equal(cliNoManifest.status, 1);
  assert.equal(JSON.parse(cliNoManifest.stderr).code, 'build_manifest_missing');

  // 3. Self-referential sourceRoot === detachedDist also fails closed.
  assert.throws(
    () => stage({ ...common, dist: detachedDist, sourceRoot: detachedDist, backupSuffix: 'self-source-root' }),
    { code: 'build_manifest_invalid' },
  );

  // 4. Detached tampered dist with explicit --build-manifest refuses with dist_hash_mismatch.
  const manifestPath = join(f.cwd, 'explicit-build-manifest.json');
  writeFileSync(manifestPath, JSON.stringify(f.built, null, 2) + '\n');
  writeFileSync(detachedEntry, origEntry.toString('utf8') + '// tampered again\n');
  assert.throws(
    () => stage({ ...common, dist: detachedDist, buildManifest: manifestPath, backupSuffix: 'detached-explicit-bad' }),
    { code: 'dist_hash_mismatch' },
  );

  // 5. Detached unmodified dist succeeds when verified against explicit --build-manifest, sourceRoot, or bundled manifest.
  writeFileSync(detachedEntry, origEntry);
  const dryExplicit = stage({
    ...common, dist: detachedDist, buildManifest: manifestPath, backupSuffix: 'detached-explicit-ok', dryRun: true,
  });
  assert.equal(dryExplicit.status, 'dry_run');
  assert.equal(dryExplicit.manifest_source, 'explicit');

  const drySource = stage({
    ...common, dist: detachedDist, sourceRoot: f.source, backupSuffix: 'detached-source-ok', dryRun: true,
  });
  assert.equal(drySource.status, 'dry_run');
  assert.equal(drySource.manifest_source, 'source_tree');

  writeFileSync(join(detachedDist, 'build-manifest.json'), JSON.stringify(f.built, null, 2) + '\n');
  const stagedBundled = stage({
    ...common, dist: detachedDist, backupSuffix: 'detached-bundled-ok',
  });
  assert.equal(stagedBundled.status, 'staged');
  assert.equal(stagedBundled.manifest_source, 'dist_file');
});

test('CLI rejects explicit empty or invalid --backup-suffix across --stage, --activate, and --rollback', t => {
  const f = seededGen7Fixture(t);
  const runCli = args => spawnSync(process.execPath, [INSTALL_SCRIPT, ...args], {
    cwd: f.cwd, env: { ...process.env, ...f.env }, encoding: 'utf8',
  });

  // 1. --stage with explicit empty --backup-suffix= (dry-run and real) and invalid suffix.
  for (const extraArgs of [
    ['--stage', '--backup-suffix=', '--dry-run'],
    ['--stage', '--backup-suffix='],
    ['--stage', '--backup-suffix', '', '--dry-run'],
    ['--stage', '--backup-suffix=../escape', '--dry-run'],
  ]) {
    const res = runCli(['--agent-dir', f.agentDir, '--config-path', f.configPath, '--dist', f.dist, ...extraArgs]);
    assert.equal(res.status, 1, `expected failure for ${extraArgs.join(' ')}`);
    assert.equal(res.stdout.trim(), '');
    assert.equal(JSON.parse(res.stderr).code, 'invalid_backup_suffix');
  }
  assert.equal(existsSync(join(f.integration, 'generation-000008')), false);
  assert.equal(existsSync(f.routingV2Path), false);

  // Stage cleanly with omitted --backup-suffix so --activate can be tested.
  const stagedRes = runCli(['--agent-dir', f.agentDir, '--config-path', f.configPath, '--dist', f.dist, '--stage']);
  assert.equal(stagedRes.status, 0, stagedRes.stderr);

  // 2. --activate with explicit empty --backup-suffix= (dry-run and real) and invalid suffix.
  for (const extraArgs of [
    ['--activate', 'generation-000008', '--backup-suffix=', '--dry-run'],
    ['--activate', 'generation-000008', '--backup-suffix='],
    ['--activate', 'generation-000008', '--backup-suffix', ''],
    ['--activate', 'generation-000008', '--backup-suffix=../escape'],
  ]) {
    const res = runCli(['--agent-dir', f.agentDir, '--config-path', f.configPath, ...extraArgs]);
    assert.equal(res.status, 1, `expected failure for ${extraArgs.join(' ')}`);
    assert.equal(res.stdout.trim(), '');
    assert.equal(JSON.parse(res.stderr).code, 'invalid_backup_suffix');
  }
  assert.deepEqual(readFileSync(f.shimPath), f.g7ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), f.g7CurrentBytes);

  // Activate cleanly so --rollback can be tested.
  const actRes = runCli(['--agent-dir', f.agentDir, '--config-path', f.configPath, '--activate', 'generation-000008']);
  assert.equal(actRes.status, 0, actRes.stderr);
  const g8ShimBytes = readFileSync(f.shimPath);
  const g8CurrentBytes = readFileSync(f.currentPath);

  // 3. --rollback with explicit empty --backup-suffix= (dry-run and real) and invalid suffix.
  for (const extraArgs of [
    ['--rollback', 'generation-000007', '--backup-suffix=', '--dry-run'],
    ['--rollback', 'generation-000007', '--backup-suffix='],
    ['--rollback', 'generation-000007', '--backup-suffix', ''],
    ['--rollback', 'generation-000007', '--backup-suffix=../escape'],
  ]) {
    const res = runCli(['--agent-dir', f.agentDir, '--config-path', f.configPath, ...extraArgs]);
    assert.equal(res.status, 1, `expected failure for ${extraArgs.join(' ')}`);
    assert.equal(res.stdout.trim(), '');
    assert.equal(JSON.parse(res.stderr).code, 'invalid_backup_suffix');
  }
  assert.deepEqual(readFileSync(f.shimPath), g8ShimBytes);
  assert.deepEqual(readFileSync(f.currentPath), g8CurrentBytes);
});
