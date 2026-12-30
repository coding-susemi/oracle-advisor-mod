// allow: SIZE_OK — Todo 8 allowlist restricts edits to scripts/install.mjs (install, stage, activate, rollback, and atomic pair commit).
import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ENTRY, fileHashes, runtimeFiles } from './build.mjs';
import { installOraclePolicy, uninstallOraclePolicy } from './oracle-policy.mjs';
import { validateRoutingV2 } from '../src/seams.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MARKER = '// managed by omo-oracle-advisor';
const GENERATION_RE = /^generation-(\d{6})$/;
const BACKUP_SUFFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const DEFAULT_FS = Object.freeze({
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, unlinkSync, writeFileSync,
});

const fail = (code, message = code) => Object.assign(new Error(message), { code });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isValidSha256 = value => typeof value === 'string' && SHA256_RE.test(value);
const resolveFsOps = fsOps => (fsOps ? { ...DEFAULT_FS, ...fsOps } : DEFAULT_FS);
const shimSource = generation => `${MARKER}\nexport { default } from '../oracle-advisor/integration/${generation}/${ENTRY}';\n`;

function utcDateStamp(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw fail('invalid_timestamp', 'Invalid date provided for backup suffix.');
  return `${String(date.getUTCFullYear()).padStart(4, '0')}${String(date.getUTCMonth() + 1).padStart(2, '0')}${String(date.getUTCDate()).padStart(2, '0')}`;
}

function replaceWrite(path, text) {
  const temporary = `${path}.tmp-${randomUUID()}`;
  try {
    writeFileSync(temporary, text, { flag: 'wx' });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

function refuseLink(path, ops = DEFAULT_FS) {
  if (ops.existsSync(path) && ops.lstatSync(path).isSymbolicLink()) throw fail('symlink_target_refused', path);
}

function validateGeneration(generation) {
  if (typeof generation !== 'string' || !GENERATION_RE.test(generation)) {
    throw fail('invalid_generation', `Generation must match generation-NNNNNN: ${generation}`);
  }
  return generation;
}

function validateBackupSuffix(suffix) {
  if (typeof suffix !== 'string' || !BACKUP_SUFFIX_RE.test(suffix)) {
    throw fail('invalid_backup_suffix', `Backup suffix must match ${BACKUP_SUFFIX_RE}: ${suffix}`);
  }
  return suffix;
}

function nextGenerationName(integration, ops = DEFAULT_FS) {
  const numbers = ops.existsSync(integration)
    ? ops.readdirSync(integration)
      .map(name => GENERATION_RE.exec(name))
      .filter(Boolean)
      .map(match => Number(match[1]))
    : [];
  return `generation-${String(Math.max(0, ...numbers) + 1).padStart(6, '0')}`;
}

function resolveManagedLayout({ agentDir, configPath, ops }) {
  if (!agentDir) throw fail('agent_dir_required', 'Use --agent-dir <existing directory>.');
  const resolvedAgentDir = resolve(agentDir);
  refuseLink(resolvedAgentDir, ops);
  if (!ops.existsSync(resolvedAgentDir) || !ops.lstatSync(resolvedAgentDir).isDirectory()) {
    throw fail('agent_dir_required', 'Use --agent-dir <existing directory>.');
  }
  const resolvedConfigPath = resolve(configPath ?? join(dirname(resolvedAgentDir), 'omo.jsonc'));
  const base = join(resolvedAgentDir, 'oracle-advisor');
  const integration = join(base, 'integration');
  const currentPath = join(base, 'current.json');
  const routingPath = join(base, 'routing.json');
  const routingV2Path = join(base, 'routing.v2.json');
  const extensions = join(resolvedAgentDir, 'extensions');
  const shimPath = join(extensions, 'omo-oracle-advisor.js');
  for (const path of [base, integration, currentPath, routingPath, routingV2Path, extensions, shimPath]) {
    refuseLink(path, ops);
  }
  if (ops.existsSync(shimPath) && ops.readFileSync(shimPath, 'utf8').split(/\r?\n/, 1)[0] !== MARKER) {
    throw fail('foreign_shim', 'Refusing non-managed omo-oracle-advisor.js; nothing changed.');
  }
  return {
    agentDir: resolvedAgentDir, configPath: resolvedConfigPath,
    base, integration, currentPath, routingPath, routingV2Path, extensions, shimPath,
  };
}

function listRelativeFiles(directory, ops = DEFAULT_FS, prefix = '') {
  const entries = ops.readdirSync(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(directory, entry.name);
    refuseLink(full, ops);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...listRelativeFiles(full, ops, rel));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files.sort();
}

function verifyHashMapMatch(expectedSha256, actualSha256, code) {
  const expectedFiles = Object.keys(expectedSha256).sort();
  const actualFiles = Object.keys(actualSha256).sort();
  if (expectedFiles.length !== actualFiles.length || expectedFiles.some((file, index) => file !== actualFiles[index])) {
    throw fail(code, 'File inventory does not match expected manifest.');
  }
  for (const file of expectedFiles) {
    if (actualSha256[file] !== expectedSha256[file]) {
      throw fail(code, `SHA-256 mismatch for ${file}.`);
    }
  }
}

function verifyDirectoryHashes(directory, expectedSha256, { code = 'staged_hash_mismatch', ops = DEFAULT_FS } = {}) {
  const actualFiles = listRelativeFiles(directory, ops);
  const actualSha256 = Object.fromEntries(actualFiles.map(file => [file, sha(ops.readFileSync(join(directory, file)))]));
  verifyHashMapMatch(expectedSha256, actualSha256, code);
  return actualSha256;
}

function parseRoutingV2Bytes(bytes, label) {
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) throw fail('routing_v2_invalid', `Invalid JSON in ${label}: ${error.message}`);
    throw error;
  }
  const checked = validateRoutingV2(parsed);
  if (!checked.valid) throw fail('routing_v2_invalid', `Invalid v2 routing table in ${label}: ${checked.error}`);
  return parsed;
}

function readBuildManifest(manifestInput, ops) {
  let manifest = manifestInput;
  if (typeof manifestInput === 'string') {
    if (!manifestInput.trim()) throw fail('build_manifest_invalid', 'Build manifest path must not be empty.');
    const manifestPath = resolve(manifestInput);
    refuseLink(manifestPath, ops);
    if (!ops.existsSync(manifestPath)) throw fail('build_manifest_invalid', `Build manifest not found: ${manifestPath}`);
    try {
      manifest = JSON.parse(ops.readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      if (error instanceof SyntaxError) throw fail('build_manifest_invalid', `Invalid build manifest JSON: ${error.message}`);
      throw error;
    }
  }
  if (!isPlainObject(manifest) || !isPlainObject(manifest.sha256)) {
    throw fail('build_manifest_invalid', 'Build manifest must provide a sha256 map.');
  }
  const hashEntries = Object.entries(manifest.sha256);
  if (hashEntries.length === 0 || hashEntries.some(([, digest]) => !isValidSha256(digest))) {
    throw fail('build_manifest_invalid', 'Build manifest sha256 map must contain valid SHA-256 hex digests.');
  }
  if (manifest.entry !== undefined && manifest.entry !== ENTRY) {
    throw fail('build_manifest_invalid', `Unexpected build manifest entry: ${manifest.entry}`);
  }
  return manifest;
}

function verifyDistAgainstManifest({ dist, buildManifest, sourceRoot, ops }) {
  const resolvedDist = resolve(dist);
  refuseLink(resolvedDist, ops);
  if (!ops.existsSync(join(resolvedDist, ENTRY))) throw fail('dist_missing', 'Run npm run build first.');
  if (!ops.existsSync(join(resolvedDist, 'config/routing.default.json'))) {
    throw fail('routing_default_missing', 'Generation dist is missing config/routing.default.json.');
  }
  const files = runtimeFiles(resolvedDist);
  const distSha256 = fileHashes(resolvedDist, files);
  const actualFiles = listRelativeFiles(resolvedDist, ops).filter(file => file !== 'build-manifest.json');
  if (actualFiles.length !== files.length || actualFiles.some((file, index) => file !== files[index])) {
    throw fail('dist_hash_mismatch', 'dist/ contains unexpected or missing files relative to runtime graph.');
  }
  if (buildManifest !== undefined) {
    const expected = readBuildManifest(buildManifest, ops);
    verifyHashMapMatch(expected.sha256, distSha256, 'dist_hash_mismatch');
    return { dist: resolvedDist, files, sha256: distSha256, manifestSource: 'explicit' };
  }
  const distManifestPath = join(resolvedDist, 'build-manifest.json');
  if (ops.existsSync(distManifestPath)) {
    const expected = readBuildManifest(distManifestPath, ops);
    verifyHashMapMatch(expected.sha256, distSha256, 'dist_hash_mismatch');
    return { dist: resolvedDist, files, sha256: distSha256, manifestSource: 'dist_file' };
  }
  if (sourceRoot !== undefined) {
    if (typeof sourceRoot !== 'string' || !sourceRoot.trim()) {
      throw fail('build_manifest_invalid', 'sourceRoot must be a non-empty directory path.');
    }
    const resolvedSourceRoot = resolve(sourceRoot);
    refuseLink(resolvedSourceRoot, ops);
    if (resolvedSourceRoot === resolvedDist) {
      throw fail('build_manifest_invalid', 'sourceRoot must be independent from dist.');
    }
    if (!ops.existsSync(join(resolvedSourceRoot, ENTRY))) {
      throw fail('build_manifest_missing', `Verified sourceRoot is missing ${ENTRY}: ${resolvedSourceRoot}`);
    }
    const expectedSha = fileHashes(resolvedSourceRoot, runtimeFiles(resolvedSourceRoot));
    verifyHashMapMatch(expectedSha, distSha256, 'dist_hash_mismatch');
    return { dist: resolvedDist, files, sha256: distSha256, manifestSource: 'source_tree' };
  }
  const parentDir = dirname(resolvedDist);
  if (parentDir !== resolvedDist && ops.existsSync(join(parentDir, ENTRY))) {
    refuseLink(parentDir, ops);
    const expectedSha = fileHashes(parentDir, runtimeFiles(parentDir));
    verifyHashMapMatch(expectedSha, distSha256, 'dist_hash_mismatch');
    return { dist: resolvedDist, files, sha256: distSha256, manifestSource: 'source_tree' };
  }
  throw fail(
    'build_manifest_missing',
    'Refusing to stage detached dist without --build-manifest, dist/build-manifest.json, or a verified sourceRoot.',
  );
}

function verifyZeroPolicyDrift({ layout, current, cwd, env, ops }) {
  if (current?.policy?.config_path && resolve(current.policy.config_path) !== layout.configPath) {
    throw fail('policy_target_mismatch');
  }
  let manifestPath = null;
  if (current?.policy?.manifest_path && ops.existsSync(current.policy.manifest_path)) {
    const prior = JSON.parse(ops.readFileSync(current.policy.manifest_path, 'utf8'));
    if (prior.status !== 'restored') {
      const checked = uninstallOraclePolicy({
        configPath: layout.configPath, manifestPath: current.policy.manifest_path, dryRun: true,
      });
      if (checked.status === 'drift') throw fail('policy_drift', 'Managed policy drift detected in omo.jsonc.');
      manifestPath = current.policy.manifest_path;
    }
  }
  const policy = installOraclePolicy({
    configPath: layout.configPath,
    manifestPath: manifestPath ?? join(layout.base, 'oracle-policy-preflight.json'),
    cwd, env, allProfiles: true, dryRun: true,
  });
  if (policy.status !== 'unchanged') {
    throw fail('policy_drift', 'omo.jsonc oracle policy is not covered or has drifted; refusing without editing omo.jsonc.');
  }
  return {
    status: 'unchanged', config_path: layout.configPath,
    config_sha256: policy.before_sha256, manifest_path: manifestPath,
  };
}

function writeExclusive(ops, filePath, data, collisionCode = 'backup_exists') {
  try {
    ops.writeFileSync(filePath, data, { flag: 'wx' });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
      throw fail(collisionCode, `Refusing to overwrite existing file: ${filePath}`);
    }
    throw error;
  }
}

function commitShimAndCurrent({
  ops, shimPath, nextShimBytes, priorShimBytes, currentPath, nextCurrentBytes,
}) {
  const nonce = randomUUID();
  const shimTemp = `${shimPath}.tmp-${nonce}`;
  const currentTemp = `${currentPath}.tmp-${nonce}`;
  let shimSwapped = false;
  try {
    ops.writeFileSync(shimTemp, nextShimBytes, { flag: 'wx' });
    ops.writeFileSync(currentTemp, nextCurrentBytes, { flag: 'wx' });
    ops.renameSync(shimTemp, shimPath);
    shimSwapped = true;
    ops.renameSync(currentTemp, currentPath);
  } catch (error) {
    if (shimSwapped) {
      const rollbackTemp = `${shimPath}.rollback-${randomUUID()}`;
      try {
        if (priorShimBytes !== null) {
          ops.writeFileSync(rollbackTemp, priorShimBytes, { flag: 'wx' });
          ops.renameSync(rollbackTemp, shimPath);
        } else {
          ops.unlinkSync(shimPath);
        }
        if (error && typeof error === 'object') error.recovered = true;
      } catch (recoveryError) {
        if (error && typeof error === 'object') {
          error.recovered = false;
          error.recoveryError = recoveryError;
          error.recoveryState = {
            inconsistent: true,
            shim_path: shimPath,
            current_path: currentPath,
            shim_updated: true,
            current_updated: false,
            detail: 'Shim was updated before current.json commit failed and automatic shim recovery failed; shim and current.json are inconsistent.',
          };
        }
      } finally {
        ops.rmSync(rollbackTemp, { force: true });
      }
    } else if (error && typeof error === 'object') {
      error.recovered = true;
    }
    throw error;
  } finally {
    ops.rmSync(shimTemp, { force: true });
    ops.rmSync(currentTemp, { force: true });
  }
}

function readActivationRecords(base, ops) {
  if (!ops.existsSync(base)) return [];
  return ops.readdirSync(base)
    .filter(name => /^activation-.*\.json$/.test(name))
    .map(name => {
      const full = join(base, name);
      refuseLink(full, ops);
      let record;
      try {
        record = JSON.parse(ops.readFileSync(full, 'utf8'));
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw fail('rollback_backup_corrupt', `Invalid activation record JSON (${name}): ${error.message}`);
        }
        throw error;
      }
      return { filename: name, path: full, record };
    })
    .sort((a, b) => String(b.record?.activated_at ?? '').localeCompare(String(a.record?.activated_at ?? '')));
}

function validateActivationBackupRecord(entry, { layout, current, generation, backupSuffix }) {
  const rec = entry.record;
  if (!isPlainObject(rec) || rec.version !== 1 || rec.status !== 'activated' || !isPlainObject(rec.previous)) {
    throw fail('rollback_backup_corrupt', `Activation record ${entry.filename} is invalid or incomplete.`);
  }
  if (typeof rec.generation !== 'string' || !GENERATION_RE.test(rec.generation)) {
    throw fail('rollback_backup_corrupt', `Activation record ${entry.filename} has invalid activated generation.`);
  }
  if (typeof rec.backup_suffix !== 'string' || !BACKUP_SUFFIX_RE.test(rec.backup_suffix)) {
    throw fail('rollback_backup_corrupt', `Activation record ${entry.filename} has invalid backup_suffix.`);
  }
  if (entry.filename !== `activation-${rec.generation}-${rec.backup_suffix}.json`) {
    throw fail('rollback_backup_corrupt', `Activation record filename mismatch: ${entry.filename}`);
  }
  if (!isValidSha256(rec.shim_sha256) || !isValidSha256(rec.current_sha256)) {
    throw fail('rollback_backup_corrupt', `Activation record ${entry.filename} is missing valid activated SHA-256 hashes.`);
  }
  if (rec.previous.generation !== generation || rec.previous.backup_suffix !== rec.backup_suffix) {
    throw fail('rollback_backup_corrupt', `Activation record ${entry.filename} does not match ${generation}.`);
  }
  if (backupSuffix !== undefined && rec.backup_suffix !== backupSuffix) {
    throw fail('rollback_backup_corrupt', `Activation record ${entry.filename} does not match suffix ${backupSuffix}.`);
  }
  if (!isValidSha256(rec.previous.shim_sha256) || !isValidSha256(rec.previous.current_sha256)) {
    throw fail('rollback_backup_corrupt', `Activation record ${entry.filename} is missing valid expected backup SHA-256 hashes.`);
  }
  const expectedShimBackupPath = join(layout.base, `omo-oracle-advisor.js.bak-${rec.backup_suffix}`);
  const expectedCurrentBackupPath = join(layout.base, `current.json.bak-${rec.backup_suffix}`);
  if (typeof rec.previous.shim_backup_path !== 'string' ||
      typeof rec.previous.current_backup_path !== 'string' ||
      resolve(rec.previous.shim_backup_path) !== resolve(expectedShimBackupPath) ||
      resolve(rec.previous.current_backup_path) !== resolve(expectedCurrentBackupPath)) {
    throw fail('rollback_backup_corrupt', `Activation record ${entry.filename} has invalid backup paths.`);
  }
  if (current?.generation === rec.generation && current?.previous?.backup_suffix === rec.backup_suffix) {
    if (current.previous.generation !== generation ||
        current.previous.shim_sha256 !== rec.previous.shim_sha256 ||
        current.previous.current_sha256 !== rec.previous.current_sha256 ||
        typeof current.previous.shim_backup_path !== 'string' ||
        typeof current.previous.current_backup_path !== 'string' ||
        resolve(current.previous.shim_backup_path) !== resolve(expectedShimBackupPath) ||
        resolve(current.previous.current_backup_path) !== resolve(expectedCurrentBackupPath)) {
      throw fail('rollback_backup_corrupt', `Activation record ${entry.filename} disagrees with current.json prior metadata.`);
    }
  }
  return {
    generation,
    backup_suffix: rec.backup_suffix,
    shim_backup_path: expectedShimBackupPath,
    current_backup_path: expectedCurrentBackupPath,
    shim_sha256: rec.previous.shim_sha256,
    current_sha256: rec.previous.current_sha256,
    activation_record_path: entry.path,
  };
}

function findRollbackBackup({ layout, current, generation, backupSuffix, ops }) {
  const activations = readActivationRecords(layout.base, ops);
  if (backupSuffix !== undefined) {
    validateBackupSuffix(backupSuffix);
    const matches = activations.filter(entry =>
      entry.record?.previous?.generation === generation &&
      (entry.record?.backup_suffix === backupSuffix || entry.record?.previous?.backup_suffix === backupSuffix));
    if (matches.length === 0) {
      throw fail(
        'rollback_backup_missing',
        `No verified activation record found for ${generation} with backup suffix ${backupSuffix}.`,
      );
    }
    const preferred = matches.find(entry => entry.record?.generation === current?.generation) ?? matches[0];
    return validateActivationBackupRecord(preferred, { layout, current, generation, backupSuffix });
  }
  if (current?.previous?.generation === generation) {
    const currentSuffix = current.previous.backup_suffix;
    if (typeof currentSuffix !== 'string' || !BACKUP_SUFFIX_RE.test(currentSuffix)) {
      throw fail('rollback_backup_corrupt', `current.json previous metadata has invalid backup_suffix for ${generation}.`);
    }
    const matched = activations.find(entry =>
      entry.record?.generation === current.generation &&
      entry.record?.backup_suffix === currentSuffix &&
      entry.record?.previous?.generation === generation);
    if (!matched) {
      throw fail(
        'rollback_backup_missing',
        `No verified activation record found for ${generation} with backup suffix ${currentSuffix}.`,
      );
    }
    return validateActivationBackupRecord(matched, { layout, current, generation, backupSuffix: currentSuffix });
  }
  const fromJournal = activations.find(entry => entry.record?.previous?.generation === generation);
  if (fromJournal) {
    return validateActivationBackupRecord(fromJournal, { layout, current, generation });
  }
  throw fail('rollback_backup_missing', `No verified activation record found to restore ${generation}.`);
}

export function install({
  agentDir, dist = join(ROOT, 'dist'), configPath,
  dryRun = false, uninstall = false, cwd = process.cwd(), env = process.env,
}) {
  if (!agentDir) throw fail('agent_dir_required', 'Use --agent-dir <existing directory>.');
  agentDir = resolve(agentDir);
  refuseLink(agentDir);
  if (!lstatSync(agentDir).isDirectory()) throw fail('agent_dir_required');
  configPath = resolve(configPath ?? join(dirname(agentDir), 'omo.jsonc'));
  const base = join(agentDir, 'oracle-advisor');
  const integration = join(base, 'integration');
  const currentPath = join(base, 'current.json');
  const routingPath = join(base, 'routing.json');
  const extensions = join(agentDir, 'extensions');
  const shimPath = join(extensions, 'omo-oracle-advisor.js');
  for (const path of [base, integration, currentPath, routingPath, extensions, shimPath]) refuseLink(path);
  // Check ownership before policy preflight or creating even a directory.
  if (existsSync(shimPath) && readFileSync(shimPath, 'utf8').split(/\r?\n/, 1)[0] !== MARKER) {
    throw fail('foreign_shim', 'Refusing non-managed omo-oracle-advisor.js; nothing changed.');
  }
  const current = existsSync(currentPath) ? JSON.parse(readFileSync(currentPath, 'utf8')) : null;
  if (current?.policy?.config_path && resolve(current.policy.config_path) !== configPath) {
    throw fail('policy_target_mismatch');
  }
  if (uninstall) {
    let policy = current?.policy?.manifest_path && existsSync(current.policy.manifest_path)
      ? uninstallOraclePolicy({ configPath, manifestPath: current.policy.manifest_path, dryRun: true })
      : { status: 'unchanged' };
    if (policy.status === 'drift') throw fail('policy_drift', 'Managed policy drift; shim and config left intact.');
    let routingAction = 'none';
    if (existsSync(routingPath)) {
      const routingBytes = readFileSync(routingPath);
      const currentHash = createHash('sha256').update(routingBytes).digest('hex');
      const expectedDefaultHash = current?.routing?.default_sha256;
      if (expectedDefaultHash && currentHash === expectedDefaultHash) {
        routingAction = 'removed';
      } else {
        routingAction = 'routing_kept_modified';
      }
    }
    if (!dryRun) {
      if (current?.policy?.manifest_path && existsSync(current.policy.manifest_path)) {
        policy = uninstallOraclePolicy({ configPath, manifestPath: current.policy.manifest_path });
      }
      if (existsSync(shimPath)) unlinkSync(shimPath);
      if (routingAction === 'removed' && existsSync(routingPath)) {
        unlinkSync(routingPath);
      }
    }
    const kept = ['generations', 'current.json', 'policy backups and manifests', 'logs'];
    if (routingAction === 'routing_kept_modified') kept.push('routing.json');
    return {
      status: dryRun ? 'dry_run' : 'uninstalled', agent_dir: agentDir,
      shim_path: shimPath, policy, routing: routingAction, kept,
    };
  }
  if (!existsSync(join(dist, ENTRY))) throw fail('dist_missing', 'Run npm run build first.');
  const defaultRoutingSource = join(dist, 'config/routing.default.json');
  if (!existsSync(defaultRoutingSource)) {
    throw fail('routing_default_missing', 'Generation dist is missing config/routing.default.json.');
  }
  const defaultRoutingBytes = readFileSync(defaultRoutingSource);
  const defaultRoutingSha = createHash('sha256').update(defaultRoutingBytes).digest('hex');

  const files = runtimeFiles(dist);
  const sha256 = fileHashes(dist, files);

  const routingExists = existsSync(routingPath);
  const routingStatus = routingExists ? 'preserved' : 'created';
  const routingSha = routingExists
    ? createHash('sha256').update(readFileSync(routingPath)).digest('hex')
    : defaultRoutingSha;
  const manifestDefaultSha = routingExists
    ? (current?.routing?.default_sha256 ?? defaultRoutingSha)
    : defaultRoutingSha;

  const numbers = existsSync(integration) ? readdirSync(integration)
    .map(name => /^generation-(\d{6})$/.exec(name)).filter(Boolean).map(match => Number(match[1])) : [];
  const generation = `generation-${String(Math.max(0, ...numbers) + 1).padStart(6, '0')}`;
  const generationPath = join(integration, generation);
  let manifestPath = join(base, `oracle-policy-${generation}.json`);
  if (current?.policy?.manifest_path && existsSync(current.policy.manifest_path)) {
    const prior = JSON.parse(readFileSync(current.policy.manifest_path, 'utf8'));
    if (prior.status !== 'restored') {
      const checked = uninstallOraclePolicy({ configPath, manifestPath: current.policy.manifest_path, dryRun: true });
      if (checked.status === 'drift') throw fail('policy_drift');
      manifestPath = current.policy.manifest_path;
    }
  }
  const policyOptions = { configPath, manifestPath, cwd, env, allProfiles: true };
  const policy = installOraclePolicy({ ...policyOptions, dryRun: true });
  const report = {
    status: dryRun ? 'dry_run' : 'installed', generation, generation_path: generationPath,
    agent_dir: agentDir, shim_path: shimPath, entry: ENTRY, sha256, policy,
    routing: { path: routingPath, status: routingStatus, sha256: routingSha },
  };
  if (dryRun) return report;
  mkdirSync(generationPath, { recursive: true });
  for (const file of files) {
    const target = join(generationPath, file);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(dist, file), target);
  }
  report.policy = installOraclePolicy(policyOptions);
  mkdirSync(base, { recursive: true });
  const manifest = {
    generation, installed_at: new Date().toISOString(), entry: ENTRY, sha256,
    policy: { config_path: configPath,
      manifest_path: existsSync(manifestPath) ? manifestPath : null },
    routing: { status: routingStatus, sha256: routingSha, default_sha256: manifestDefaultSha },
  };
  replaceWrite(currentPath, JSON.stringify(manifest, null, 2) + '\n');
  mkdirSync(extensions, { recursive: true });
  replaceWrite(shimPath, `${MARKER}\nexport { default } from '../oracle-advisor/integration/${generation}/${ENTRY}';\n`);
  if (!routingExists) {
    replaceWrite(routingPath, defaultRoutingBytes.toString('utf8'));
  }
  return report;
}

export function stage({
  agentDir, dist = join(ROOT, 'dist'), configPath, buildManifest, sourceRoot,
  generation: requestedGeneration, backupSuffix, dryRun = false,
  cwd = process.cwd(), env = process.env, now = new Date(), fsOps,
}) {
  const ops = resolveFsOps(fsOps);
  const layout = resolveManagedLayout({ agentDir, configPath, ops });
  const currentBytes = ops.existsSync(layout.currentPath) ? ops.readFileSync(layout.currentPath) : null;
  const current = currentBytes ? JSON.parse(currentBytes.toString('utf8')) : null;
  const shimBytes = ops.existsSync(layout.shimPath) ? ops.readFileSync(layout.shimPath) : null;

  const generation = requestedGeneration
    ? validateGeneration(requestedGeneration)
    : nextGenerationName(layout.integration, ops);
  const generationPath = join(layout.integration, generation);
  const stageJournalPath = join(layout.base, `stage-${generation}.json`);
  const effectiveSuffix = validateBackupSuffix(
    backupSuffix === undefined ? `before-${generation}-${utcDateStamp(now)}` : backupSuffix,
  );
  const routingBackupPath = join(layout.base, `routing.json.bak-${effectiveSuffix}`);
  for (const path of [generationPath, stageJournalPath, routingBackupPath]) refuseLink(path, ops);

  if (ops.existsSync(generationPath)) throw fail('generation_exists', `Generation already exists: ${generation}`);
  if (ops.existsSync(stageJournalPath)) throw fail('stage_journal_exists', `Stage journal already exists: ${stageJournalPath}`);

  const verifiedDist = verifyDistAgainstManifest({ dist, buildManifest, sourceRoot, ops });
  const defaultRoutingBytes = ops.readFileSync(join(verifiedDist.dist, 'config/routing.default.json'));
  parseRoutingV2Bytes(defaultRoutingBytes, 'dist/config/routing.default.json');
  const defaultRoutingSha = sha(defaultRoutingBytes);

  const routingV2Exists = ops.existsSync(layout.routingV2Path);
  let routingV2Sha = defaultRoutingSha;
  if (routingV2Exists) {
    const existingV2Bytes = ops.readFileSync(layout.routingV2Path);
    parseRoutingV2Bytes(existingV2Bytes, 'routing.v2.json');
    routingV2Sha = sha(existingV2Bytes);
  }

  const routingV1Exists = ops.existsSync(layout.routingPath);
  const routingV1Bytes = routingV1Exists ? ops.readFileSync(layout.routingPath) : null;
  const routingV1Sha = routingV1Bytes ? sha(routingV1Bytes) : null;
  if (routingV1Exists && ops.existsSync(routingBackupPath)) {
    throw fail('backup_exists', `Refusing to overwrite existing backup: ${routingBackupPath}`);
  }

  const policy = verifyZeroPolicyDrift({ layout, current, cwd, env, ops });
  const stagedAt = (now instanceof Date ? now : new Date(now)).toISOString();
  const journal = {
    version: 1,
    status: 'staged',
    generation,
    generation_path: generationPath,
    staged_at: stagedAt,
    agent_dir: layout.agentDir,
    config_path: layout.configPath,
    entry: ENTRY,
    manifest_source: verifiedDist.manifestSource,
    sha256: verifiedDist.sha256,
    policy,
    backup_suffix: effectiveSuffix,
    routing_v1: {
      path: layout.routingPath,
      status: routingV1Exists ? 'backed_up' : 'absent',
      sha256: routingV1Sha,
      backup_path: routingV1Exists ? routingBackupPath : null,
      backup_sha256: routingV1Sha,
    },
    routing_v2: {
      path: layout.routingV2Path,
      status: routingV2Exists ? 'preserved' : 'created',
      sha256: routingV2Sha,
      default_sha256: defaultRoutingSha,
    },
    prior: {
      generation: current?.generation ?? null,
      shim_path: layout.shimPath,
      shim_sha256: shimBytes ? sha(shimBytes) : null,
      current_path: layout.currentPath,
      current_sha256: currentBytes ? sha(currentBytes) : null,
    },
  };

  if (dryRun) return { ...journal, status: 'dry_run', stage_journal_path: stageJournalPath };

  ops.mkdirSync(layout.base, { recursive: true });
  if (routingV1Bytes !== null) {
    writeExclusive(ops, routingBackupPath, routingV1Bytes, 'backup_exists');
  }

  ops.mkdirSync(layout.integration, { recursive: true });
  const tempGenDir = join(layout.integration, `.stage-${generation}-${randomUUID()}`);
  try {
    ops.mkdirSync(tempGenDir, { recursive: true });
    for (const file of verifiedDist.files) {
      const target = join(tempGenDir, file);
      ops.mkdirSync(dirname(target), { recursive: true });
      ops.cpSync(join(verifiedDist.dist, file), target);
    }
    ops.renameSync(tempGenDir, generationPath);
  } finally {
    ops.rmSync(tempGenDir, { recursive: true, force: true });
  }
  try {
    verifyDirectoryHashes(generationPath, verifiedDist.sha256, { code: 'staged_hash_mismatch', ops });
  } catch (error) {
    ops.rmSync(generationPath, { recursive: true, force: true });
    throw error;
  }

  if (!routingV2Exists) {
    writeExclusive(ops, layout.routingV2Path, defaultRoutingBytes, 'routing_v2_exists');
  }
  writeExclusive(ops, stageJournalPath, JSON.stringify(journal, null, 2) + '\n', 'stage_journal_exists');
  return { ...journal, stage_journal_path: stageJournalPath };
}

export function activate({
  agentDir, generation, configPath, backupSuffix, dryRun = false,
  cwd = process.cwd(), env = process.env, now = new Date(), fsOps,
}) {
  const ops = resolveFsOps(fsOps);
  const layout = resolveManagedLayout({ agentDir, configPath, ops });
  const targetGen = validateGeneration(generation);
  const generationPath = join(layout.integration, targetGen);
  const stageJournalPath = join(layout.base, `stage-${targetGen}.json`);
  refuseLink(generationPath, ops);
  refuseLink(stageJournalPath, ops);

  if (!ops.existsSync(stageJournalPath)) {
    throw fail('stage_journal_missing', `Generation ${targetGen} has no stage journal; run --stage first.`);
  }
  const stageJournal = JSON.parse(ops.readFileSync(stageJournalPath, 'utf8'));
  if (stageJournal.generation !== targetGen || stageJournal.entry !== ENTRY || !isPlainObject(stageJournal.sha256)) {
    throw fail('stage_journal_invalid', `Stage journal is invalid for ${targetGen}.`);
  }
  if (stageJournal.config_path && resolve(stageJournal.config_path) !== layout.configPath) {
    throw fail('policy_target_mismatch');
  }
  if (!ops.existsSync(generationPath)) {
    throw fail('staged_generation_missing', `Staged generation directory missing: ${generationPath}`);
  }
  verifyDirectoryHashes(generationPath, stageJournal.sha256, { code: 'staged_hash_mismatch', ops });

  if (!ops.existsSync(layout.routingV2Path)) {
    throw fail('routing_v2_missing', `Required v2 routing sidecar missing: ${layout.routingV2Path}`);
  }
  const routingV2Bytes = ops.readFileSync(layout.routingV2Path);
  parseRoutingV2Bytes(routingV2Bytes, 'routing.v2.json');
  const routingV2Sha = sha(routingV2Bytes);

  const priorShimBytes = ops.existsSync(layout.shimPath) ? ops.readFileSync(layout.shimPath) : null;
  const priorCurrentBytes = ops.existsSync(layout.currentPath) ? ops.readFileSync(layout.currentPath) : null;
  const priorCurrent = priorCurrentBytes ? JSON.parse(priorCurrentBytes.toString('utf8')) : null;
  const policy = verifyZeroPolicyDrift({ layout, current: priorCurrent, cwd, env, ops });

  const actualPriorShimSha = priorShimBytes ? sha(priorShimBytes) : null;
  const actualPriorCurrentSha = priorCurrentBytes ? sha(priorCurrentBytes) : null;
  if (actualPriorShimSha !== (stageJournal.prior?.shim_sha256 ?? null)) {
    throw fail('prior_state_mismatch', 'Prior shim hash changed since staging.');
  }
  if (actualPriorCurrentSha !== (stageJournal.prior?.current_sha256 ?? null)) {
    throw fail('prior_state_mismatch', 'Prior current.json hash changed since staging.');
  }
  if (priorCurrent && priorShimBytes &&
      !priorShimBytes.toString('utf8').includes(`../oracle-advisor/integration/${priorCurrent.generation}/${ENTRY}`)) {
    throw fail('prior_state_mismatch', 'Prior shim does not match prior current.json generation.');
  }

  const effectiveSuffix = validateBackupSuffix(
    backupSuffix === undefined
      ? (stageJournal.backup_suffix ?? `before-${targetGen}-${utcDateStamp(now)}`)
      : backupSuffix,
  );
  const shimBackupPath = join(layout.base, `omo-oracle-advisor.js.bak-${effectiveSuffix}`);
  const currentBackupPath = join(layout.base, `current.json.bak-${effectiveSuffix}`);
  const activationJournalPath = join(layout.base, `activation-${targetGen}-${effectiveSuffix}.json`);
  for (const path of [shimBackupPath, currentBackupPath, activationJournalPath]) refuseLink(path, ops);

  if (priorShimBytes !== null && ops.existsSync(shimBackupPath)) {
    throw fail('backup_exists', `Refusing to overwrite existing shim backup: ${shimBackupPath}`);
  }
  if (priorCurrentBytes !== null && ops.existsSync(currentBackupPath)) {
    throw fail('backup_exists', `Refusing to overwrite existing current.json backup: ${currentBackupPath}`);
  }
  if (ops.existsSync(activationJournalPath)) {
    throw fail('backup_exists', `Refusing to overwrite existing activation journal: ${activationJournalPath}`);
  }

  const activatedAt = (now instanceof Date ? now : new Date(now)).toISOString();
  const nextShimBytes = Buffer.from(shimSource(targetGen), 'utf8');
  const routingV1Sha = ops.existsSync(layout.routingPath) ? sha(ops.readFileSync(layout.routingPath)) : null;
  const previous = {
    generation: priorCurrent?.generation ?? null,
    backup_suffix: effectiveSuffix,
    shim_backup_path: priorShimBytes !== null ? shimBackupPath : null,
    shim_sha256: actualPriorShimSha,
    current_backup_path: priorCurrentBytes !== null ? currentBackupPath : null,
    current_sha256: actualPriorCurrentSha,
  };
  const nextManifest = {
    generation: targetGen,
    installed_at: activatedAt,
    activated_at: activatedAt,
    entry: ENTRY,
    sha256: stageJournal.sha256,
    policy: {
      config_path: layout.configPath,
      manifest_path: priorCurrent?.policy?.manifest_path ?? policy.manifest_path ?? null,
    },
    routing: priorCurrent?.routing ?? {
      status: routingV1Sha ? 'preserved' : 'absent',
      sha256: routingV1Sha,
      default_sha256: null,
    },
    routing_v2: {
      path: layout.routingV2Path,
      status: stageJournal.routing_v2?.status ?? 'present',
      sha256: routingV2Sha,
      default_sha256: stageJournal.routing_v2?.default_sha256 ?? null,
    },
    previous,
  };
  const nextCurrentBytes = Buffer.from(JSON.stringify(nextManifest, null, 2) + '\n', 'utf8');
  const report = {
    status: dryRun ? 'dry_run' : 'activated',
    generation: targetGen,
    generation_path: generationPath,
    agent_dir: layout.agentDir,
    shim_path: layout.shimPath,
    shim_sha256: sha(nextShimBytes),
    current_path: layout.currentPath,
    current_sha256: sha(nextCurrentBytes),
    backup_suffix: effectiveSuffix,
    backups: {
      shim_backup_path: previous.shim_backup_path,
      current_backup_path: previous.current_backup_path,
    },
    activation_journal_path: activationJournalPath,
    previous,
    routing_v2: nextManifest.routing_v2,
    policy,
  };
  if (dryRun) return report;

  ops.mkdirSync(layout.base, { recursive: true });
  ops.mkdirSync(layout.extensions, { recursive: true });
  if (priorShimBytes !== null) writeExclusive(ops, shimBackupPath, priorShimBytes, 'backup_exists');
  if (priorCurrentBytes !== null) writeExclusive(ops, currentBackupPath, priorCurrentBytes, 'backup_exists');

  commitShimAndCurrent({
    ops,
    shimPath: layout.shimPath,
    nextShimBytes,
    priorShimBytes,
    currentPath: layout.currentPath,
    nextCurrentBytes,
  });

  const activationRecord = {
    version: 1,
    status: 'activated',
    generation: targetGen,
    activated_at: activatedAt,
    backup_suffix: effectiveSuffix,
    shim_path: layout.shimPath,
    shim_sha256: sha(nextShimBytes),
    current_path: layout.currentPath,
    current_sha256: sha(nextCurrentBytes),
    previous,
  };
  writeExclusive(ops, activationJournalPath, JSON.stringify(activationRecord, null, 2) + '\n', 'backup_exists');
  return report;
}

export function rollback({
  agentDir, generation, configPath, backupSuffix, dryRun = false, fsOps,
}) {
  const ops = resolveFsOps(fsOps);
  const layout = resolveManagedLayout({ agentDir, configPath, ops });
  const targetGen = validateGeneration(generation);
  const targetGenPath = join(layout.integration, targetGen);
  refuseLink(targetGenPath, ops);
  if (!ops.existsSync(join(targetGenPath, ENTRY))) {
    throw fail('rollback_target_missing', `Target generation missing: ${targetGenPath}`);
  }

  const priorShimBytes = ops.existsSync(layout.shimPath) ? ops.readFileSync(layout.shimPath) : null;
  const priorCurrentBytes = ops.existsSync(layout.currentPath) ? ops.readFileSync(layout.currentPath) : null;
  const current = priorCurrentBytes ? JSON.parse(priorCurrentBytes.toString('utf8')) : null;
  const backup = findRollbackBackup({ layout, current, generation: targetGen, backupSuffix, ops });

  refuseLink(backup.shim_backup_path, ops);
  refuseLink(backup.current_backup_path, ops);
  if (!ops.existsSync(backup.shim_backup_path) || !ops.existsSync(backup.current_backup_path)) {
    throw fail('rollback_backup_missing', `Backup files missing for ${targetGen}.`);
  }

  const targetShimBytes = ops.readFileSync(backup.shim_backup_path);
  const targetCurrentBytes = ops.readFileSync(backup.current_backup_path);
  const targetShimSha = sha(targetShimBytes);
  const targetCurrentSha = sha(targetCurrentBytes);

  if (!isValidSha256(backup.shim_sha256) || !isValidSha256(backup.current_sha256)) {
    throw fail('rollback_backup_corrupt', 'Rollback backup record is missing valid expected SHA-256 hashes.');
  }
  if (targetShimSha !== backup.shim_sha256) {
    throw fail('rollback_backup_corrupt', 'Backed-up shim SHA-256 mismatch.');
  }
  if (targetCurrentSha !== backup.current_sha256) {
    throw fail('rollback_backup_corrupt', 'Backed-up current.json SHA-256 mismatch.');
  }
  const targetShimText = targetShimBytes.toString('utf8');
  if (targetShimText.split(/\r?\n/, 1)[0] !== MARKER ||
      !targetShimText.includes(`../oracle-advisor/integration/${targetGen}/${ENTRY}`)) {
    throw fail('rollback_backup_corrupt', `Backed-up shim does not target ${targetGen}.`);
  }
  let targetCurrent;
  try {
    targetCurrent = JSON.parse(targetCurrentBytes.toString('utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) throw fail('rollback_backup_corrupt', `Backed-up current.json invalid: ${error.message}`);
    throw error;
  }
  if (!isPlainObject(targetCurrent) || targetCurrent.generation !== targetGen) {
    throw fail('rollback_backup_corrupt', `Backed-up current.json does not match ${targetGen}.`);
  }
  if (targetCurrent.policy?.config_path && resolve(targetCurrent.policy.config_path) !== layout.configPath) {
    throw fail('policy_target_mismatch');
  }
  if (isPlainObject(targetCurrent.sha256)) {
    verifyDirectoryHashes(targetGenPath, targetCurrent.sha256, { code: 'rollback_target_corrupt', ops });
  }

  const report = {
    status: dryRun ? 'dry_run' : 'rolled_back',
    generation: targetGen,
    from_generation: current?.generation ?? null,
    agent_dir: layout.agentDir,
    shim_path: layout.shimPath,
    shim_sha256: targetShimSha,
    current_path: layout.currentPath,
    current_sha256: targetCurrentSha,
    restored_from: {
      backup_suffix: backup.backup_suffix ?? null,
      shim_backup_path: backup.shim_backup_path,
      current_backup_path: backup.current_backup_path,
    },
    kept: ['generations', 'routing.json', 'routing.v2.json', 'backups', 'logs', 'omo.jsonc'],
  };
  if (dryRun) return report;

  ops.mkdirSync(layout.base, { recursive: true });
  ops.mkdirSync(layout.extensions, { recursive: true });
  commitShimAndCurrent({
    ops,
    shimPath: layout.shimPath,
    nextShimBytes: targetShimBytes,
    priorShimBytes,
    currentPath: layout.currentPath,
    nextCurrentBytes: targetCurrentBytes,
  });
  return report;
}

export function formatCliError(error) {
  const payload = {
    status: 'refused',
    code: error?.code ?? 'install_error',
    message: error?.message ?? String(error),
  };
  const recoveryFailed = error?.recovered === false || Boolean(error?.recoveryError);
  if (recoveryFailed) {
    payload.recovered = false;
    if (error?.recoveryError) {
      payload.recoveryError = {
        code: error.recoveryError?.code ?? 'recovery_error',
        message: error.recoveryError?.message ?? String(error.recoveryError),
      };
    }
    payload.recovery_status = 'recovery_failed';
    payload.state_inconsistent = true;
    if (error?.recoveryState) {
      payload.recovery_state = error.recoveryState;
    }
    payload.warning = error?.recoveryState?.detail
      ?? 'Atomic pair commit failed and automatic recovery failed; shim and current.json may be inconsistent.';
  } else if (typeof error?.recovered === 'boolean') {
    payload.recovered = error.recovered;
    payload.recovery_status = 'recovered';
  }
  return payload;
}

function runCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'agent-dir': { type: 'string' },
      'config-path': { type: 'string' },
      dist: { type: 'string' },
      'build-manifest': { type: 'string' },
      'dry-run': { type: 'boolean' },
      uninstall: { type: 'boolean' },
      stage: { type: 'boolean' },
      activate: { type: 'string' },
      rollback: { type: 'string' },
      'backup-suffix': { type: 'string' },
    },
  });
  const modeCount = [
    !!values.uninstall,
    !!values.stage,
    values.activate !== undefined,
    values.rollback !== undefined,
  ].filter(Boolean).length;
  if (modeCount > 1) {
    throw fail('conflicting_modes', 'Use at most one of --uninstall, --stage, --activate, or --rollback.');
  }
  const hasBackupSuffix = values['backup-suffix'] !== undefined;
  const backupSuffix = hasBackupSuffix ? validateBackupSuffix(values['backup-suffix']) : undefined;
  if (values['config-path'] !== undefined && !values['config-path'].trim()) {
    throw fail('invalid_config_path', 'Config path must not be empty.');
  }
  if (values.dist !== undefined && !values.dist.trim()) {
    throw fail('dist_missing', 'Dist path must not be empty.');
  }
  const shared = {
    agentDir: values['agent-dir'],
    ...(values['config-path'] !== undefined ? { configPath: values['config-path'] } : {}),
    dryRun: !!values['dry-run'],
  };
  if (values.stage) {
    return stage({
      ...shared,
      ...(values.dist !== undefined ? { dist: values.dist } : {}),
      ...(values['build-manifest'] !== undefined ? { buildManifest: values['build-manifest'] } : {}),
      ...(hasBackupSuffix ? { backupSuffix } : {}),
    });
  }
  if (values.activate !== undefined) {
    return activate({
      ...shared,
      generation: values.activate,
      ...(hasBackupSuffix ? { backupSuffix } : {}),
    });
  }
  if (values.rollback !== undefined) {
    return rollback({
      ...shared,
      generation: values.rollback,
      ...(hasBackupSuffix ? { backupSuffix } : {}),
    });
  }
  return install({
    ...shared,
    ...(values.dist !== undefined ? { dist: values.dist } : {}),
    uninstall: !!values.uninstall,
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(runCli(), null, 2));
  } catch (error) { // no-excuse-ok: catch
    console.error(JSON.stringify(formatCliError(error)));
    process.exitCode = 1;
  }
}
