// allow: SIZE_OK — Todo 5 allowlist restricts runtime edits to src/seams.mjs (v1+v2 seams, nature classifier, and sidecar loader).
// Pure modules for R3/Gen8 advisor seams: driver reading, nature classification,
// routing validation (v1 + v2), effective sidecar loader, and advisor resolution.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const VALID_AGENT_IDS = new Set(['sisyphus', 'hephaestus', 'prometheus', 'atlas']);
const PROFILE_NAME_RE_V1 = /^[a-z][a-z0-9-]{0,31}$/;
const PROFILE_NAME_RE_V2 = /^[a-z][a-z0-9_-]{0,31}$/;
const NATURE_KEY_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const PIN_GRAMMAR_RE = /^(?:[a-z0-9_.-]+\/)+([a-z0-9_.-]+)(?::[a-z0-9_.-]+)?$/i;
const LOADOUT_PREFIX = 'Loadout:';
const LINE_BREAK_SPLIT = /(\r\n|[\n\r\u2028\u2029])/;
const LINE_BREAK_SEARCH = /[\n\r\u2028\u2029]/;
const NOT_LINE_BREAK = /[^\n\r\u2028\u2029]/;
const WHITESPACE = /\s/;
const LOADOUT_NONE_RE = /^none(?:\s+-\s*.*)?$/;
const FAMILIES_V1 = ['claude', 'gpt', 'other'];
const FAMILIES_V2 = ['claude', 'gemini_pro', 'gemini_fast', 'gpt', 'deepseek', 'other'];
const PROFILE_FAMILIES = ['claude', 'gpt', 'gemini', 'other'];
const V2_TO_V1_NATURE = Object.freeze({ visual_ui_3d: 'design', lowlevel_debug: 'lowlevel' });
const PICK_FAMILIES = Object.freeze({
  claude: { family: 'claude', names: ['claude'] },
  neon: { family: 'gemini', names: ['neon', 'gemini'] },
  gemini: { family: 'gemini', names: ['neon', 'gemini'] },
  astra: { family: 'gpt', names: ['astra-xhigh', 'astra-high', 'gpt'] },
  gpt: { family: 'gpt', names: ['astra-xhigh', 'astra-high', 'gpt'] },
});

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (obj, key) => isPlainObject(obj) && Object.hasOwn(obj, key);
const tableResult = (fields = {}) => ({
  table: null, status: 'table_absent', table_state: 'absent',
  file: null, path: null, version: null, error: null, warning: null, warned: false,
  ...fields,
});

export function loadTaskNature() {
  return JSON.parse(readFileSync(new URL('../config/task-nature.json', import.meta.url), 'utf8'));
}

export function loadDefaultRouting() {
  return JSON.parse(readFileSync(new URL('../config/routing.default.json', import.meta.url), 'utf8'));
}

export function familyOf(modelId) {
  if (typeof modelId !== 'string' || modelId.length === 0) return 'unknown';
  const lower = modelId.toLowerCase();
  if (lower.includes('claude')) return 'claude';
  if (lower.startsWith('gpt-')) return 'gpt';
  return 'other';
}

export function driverFamilyOf(model) {
  if (typeof model !== 'string') return 'unknown';
  const trimmed = model.trim();
  if (!trimmed) return 'unknown';
  const segment = trimmed.split('/').at(-1) ?? '';
  const base = segment.split(':')[0].trim().toLowerCase();
  if (!base) return 'unknown';
  if (base.includes('claude')) return 'claude';
  if (base.includes('deepseek')) return 'deepseek';
  if (base.includes('gemini')) {
    if (base.includes('neon') || /(?:^|[-_.])pro(?:$|[-_.0-9])/.test(base)) return 'gemini_pro';
    if (base.includes('helium') || /(?:^|[-_.])flash(?:$|[-_.0-9])/.test(base)) return 'gemini_fast';
    return 'other';
  }
  if (/(?:^|chat|[-_.])gpt(?:$|[-_.0-9])/.test(base) || /^o[134](?:$|[-_.])/.test(base) || base.includes('codex')) {
    return 'gpt';
  }
  return 'other';
}

function profileModelFamily(model) {
  if (typeof model !== 'string') return 'unknown';
  const match = PIN_GRAMMAR_RE.exec(model);
  if (!match) return 'unknown';
  const df = driverFamilyOf(match[1]);
  if (df === 'gemini_pro' || df === 'gemini_fast') return 'gemini';
  if (df === 'claude' || df === 'gpt') return df;
  return match[1].toLowerCase().includes('gemini') ? 'gemini' : 'other';
}

export function readDriver(branch) {
  if (!Array.isArray(branch)) return null;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type === 'custom' && entry.customType === 'primary-agent/v1') {
      const data = entry.data;
      if (isPlainObject(data) && data.schemaVersion === 1 && VALID_AGENT_IDS.has(data.agentId)) {
        return { schemaVersion: 1, agentId: data.agentId };
      }
    }
  }
  return null;
}

function validateProfileFamily(prof, modelId, version) {
  if (version === 2) {
    const detected = profileModelFamily(prof.model);
    return detected === prof.family ? null : detected;
  }
  const detected = familyOf(modelId);
  if (prof.family === 'gemini') {
    return detected === 'other' && modelId.toLowerCase().includes('gemini') ? null : detected;
  }
  return detected === prof.family ? null : detected;
}

function validateProfiles(profiles, profileNames, version) {
  if (!isPlainObject(profiles)) return 'profiles must be an object';
  const nameRe = version === 2 ? PROFILE_NAME_RE_V2 : PROFILE_NAME_RE_V1;
  for (const [name, prof] of Object.entries(profiles)) {
    if (!nameRe.test(name)) return `invalid profile name: ${name}`;
    if (!isPlainObject(prof)) return `profile ${name} must be an object`;
    for (const pk of Object.keys(prof)) {
      if (pk !== 'model' && pk !== 'family') return `invalid key in profile ${name}: ${pk}`;
    }
    if (prof.model !== undefined) {
      if (typeof prof.model !== 'string') return `profile ${name}.model must be a string`;
      const match = PIN_GRAMMAR_RE.exec(prof.model);
      if (!match) return `profile ${name}.model does not match pin grammar provider/model[:level]: ${prof.model}`;
      if (!PROFILE_FAMILIES.includes(prof.family)) {
        return `profile ${name}.family required and must be claude, gpt, gemini, or other when model is set`;
      }
      const mismatch = validateProfileFamily(prof, match[1], version);
      if (mismatch !== null) {
        return `profile ${name}.family "${prof.family}" does not match detected family "${mismatch}" for model ${match[1]}`;
      }
    }
    profileNames.add(name);
  }
  return null;
}

function validateMapping(mapping, path, profileNames) {
  if (!isPlainObject(mapping)) return `${path} must be an object`;
  const keys = Object.keys(mapping);
  if (keys.length !== 2 || !keys.includes('work') || !keys.includes('completion')) {
    return `${path} must contain exactly work and completion`;
  }
  for (const kind of ['work', 'completion']) {
    if (typeof mapping[kind] !== 'string' || !profileNames.has(mapping[kind])) {
      return `${path}.${kind} must name an existing profile`;
    }
  }
  return null;
}

function validateByAgent(byAgent, profileNames) {
  if (!isPlainObject(byAgent)) return 'by_agent must be an object';
  for (const [id, mapping] of Object.entries(byAgent)) {
    if (!VALID_AGENT_IDS.has(id)) return `invalid agent id in by_agent: ${id}`;
    const err = validateMapping(mapping, `by_agent.${id}`, profileNames);
    if (err) return err;
  }
  return null;
}

function validateEscalation(escalation, profileNames) {
  if (escalation === undefined) return null;
  if (!isPlainObject(escalation)) return 'escalation must be an object';
  for (const key of Object.keys(escalation)) {
    if (key !== 'after_work_recurrence') return `unknown key in escalation: ${key}`;
  }
  const rule = escalation.after_work_recurrence;
  if (rule === undefined) return null;
  if (!isPlainObject(rule)) return 'escalation.after_work_recurrence must be an object';
  const keys = Object.keys(rule);
  if (keys.length !== 2 || !keys.includes('from_profiles') || !keys.includes('to')) {
    return 'escalation.after_work_recurrence must contain exactly from_profiles and to';
  }
  if (!Array.isArray(rule.from_profiles) || rule.from_profiles.length === 0) {
    return 'escalation.after_work_recurrence.from_profiles must be a non-empty array';
  }
  for (const p of rule.from_profiles) {
    if (typeof p !== 'string' || !profileNames.has(p)) {
      return 'escalation.after_work_recurrence.from_profiles must name an existing profile';
    }
  }
  if (typeof rule.to !== 'string' || !profileNames.has(rule.to)) {
    return 'escalation.after_work_recurrence.to must name an existing profile';
  }
  return null;
}

function validateRoutingVersion(json, version) {
  if (!isPlainObject(json)) return { valid: false, error: 'routing table must be a non-null object' };
  const allowed = version === 2
    ? new Set(['v', 'profiles', 'by_family', 'by_agent', 'by_nature', 'escalation'])
    : new Set(['v', 'profiles', 'by_family', 'by_agent', 'by_nature']);
  for (const k of Object.keys(json)) {
    if (!allowed.has(k)) return { valid: false, error: `unknown top-level key: ${k}` };
  }
  if (json.v !== version) return { valid: false, error: `unsupported version: ${json.v}` };

  const profileNames = new Set();
  const profErr = validateProfiles(json.profiles, profileNames, version);
  if (profErr) return { valid: false, error: profErr };

  if (!isPlainObject(json.by_family)) return { valid: false, error: 'by_family must be an object' };
  if (version === 1) {
    const famKeys = Object.keys(json.by_family);
    if (famKeys.length !== 3 || !FAMILIES_V1.every(k => famKeys.includes(k))) {
      return { valid: false, error: 'by_family must contain exactly claude, gpt, other' };
    }
  } else if (!Object.hasOwn(json.by_family, 'other')) {
    return { valid: false, error: 'by_family.other is required' };
  }
  for (const [fam, mapping] of Object.entries(json.by_family)) {
    if (version === 2 && !FAMILIES_V2.includes(fam)) {
      return { valid: false, error: `invalid family key in by_family: ${fam}` };
    }
    const err = validateMapping(mapping, `by_family.${fam}`, profileNames);
    if (err) return { valid: false, error: err };
  }

  const agentErr = validateByAgent(json.by_agent, profileNames);
  if (agentErr) return { valid: false, error: agentErr };

  if (!isPlainObject(json.by_nature)) return { valid: false, error: 'by_nature must be an object' };
  if (version === 1) {
    const natureKeys = Object.keys(json.by_nature);
    if (natureKeys.length !== 2 || !natureKeys.includes('design') || !natureKeys.includes('lowlevel')) {
      return { valid: false, error: 'by_nature must contain exactly design and lowlevel' };
    }
  }
  for (const [key, prof] of Object.entries(json.by_nature)) {
    if (version === 2 && (!NATURE_KEY_RE.test(key) || key === 'neutral' || key === 'mixed')) {
      return { valid: false, error: `invalid nature key in by_nature: ${key}` };
    }
    if (typeof prof !== 'string' || !profileNames.has(prof)) {
      return { valid: false, error: `by_nature.${key} must name an existing profile` };
    }
  }
  if (version === 2) {
    const escErr = validateEscalation(json.escalation, profileNames);
    if (escErr) return { valid: false, error: escErr };
  }
  return { valid: true, error: null };
}

export function validateRoutingV1(json) {
  return validateRoutingVersion(json, 1);
}

export function validateRoutingV2(json) {
  return validateRoutingVersion(json, 2);
}

export function validateRouting(json) {
  if (!isPlainObject(json)) return { valid: false, error: 'routing table must be a non-null object' };
  if (json.v === 1) return validateRoutingV1(json);
  if (json.v === 2) return validateRoutingV2(json);
  return { valid: false, error: `unsupported version: ${json.v}` };
}

function invalidTableResult(target, error, opts) {
  const warning = `oracle-advisor: invalid ${target.file} (${error}), using legacy dispatch`;
  const key = opts.sessionId ?? target.path;
  let warned = false;
  if (!opts.notified || !opts.notified.has(key)) {
    if (typeof opts.onWarning === 'function') {
      opts.notified?.add(key);
      opts.onWarning(warning, { file: target.file, path: target.path, error });
      warned = true;
    } else if (typeof opts.ctx?.ui?.notify === 'function') {
      opts.notified?.add(key);
      opts.ctx.ui.notify(warning, 'warning');
      warned = true;
    }
  }
  return tableResult({
    status: 'table_invalid', table_state: `invalid: ${error}`,
    file: target.file, path: target.path, error, warning, warned,
  });
}

export function loadEffectiveRoutingTable(options = {}) {
  const opts = typeof options === 'string' ? { agentDir: options } : (options ?? {});
  const dir = Object.hasOwn(opts, 'agentDir')
    ? opts.agentDir
    : (process.env.SENPI_CODING_AGENT_DIR ?? process.env.OMO_CODING_AGENT_DIR ?? null);
  if (typeof dir !== 'string' || dir.length === 0) return tableResult();
  for (const file of ['routing.v2.json', 'routing.json']) {
    const filePath = join(dir, 'oracle-advisor', file);
    let content;
    try {
      content = readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') continue;
      return invalidTableResult({ file, path: filePath }, err instanceof Error ? err.message : String(err), opts);
    }
    let json;
    try {
      json = JSON.parse(content);
    } catch (err) {
      if (err instanceof SyntaxError) return invalidTableResult({ file, path: filePath }, err.message, opts);
      throw err;
    }
    const checked = validateRouting(json);
    if (!checked.valid) return invalidTableResult({ file, path: filePath }, checked.error, opts);
    return tableResult({
      table: json, status: 'valid', table_state: 'valid', file, path: filePath, version: json.v,
    });
  }
  return tableResult();
}

function extractFirstLoadout(prompt) {
  if (typeof prompt !== 'string') return null;
  const parts = prompt.split(LINE_BREAK_SPLIT);
  let offset = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const content = line.trimStart();
    if (content.startsWith(LOADOUT_PREFIX)) {
      const colonEnd = offset + line.length - content.length + LOADOUT_PREFIX.length;
      let cur = colonEnd;
      while (cur < prompt.length && WHITESPACE.test(prompt[cur])) cur += 1;
      if (cur < prompt.length) {
        const rest = prompt.slice(cur);
        const end = rest.search(LINE_BREAK_SEARCH);
        return end === -1 ? rest : rest.slice(0, end);
      }
      return NOT_LINE_BREAK.test(prompt.slice(colonEnd)) ? ' ' : null;
    }
    offset += line.length + (parts[i + 1]?.length ?? 0);
  }
  return null;
}

function parseLoadoutSkills(loadoutValue) {
  if (loadoutValue === null) return null;
  const trimmed = loadoutValue.trim();
  if (LOADOUT_NONE_RE.test(trimmed)) return [];
  return trimmed.split(',').map(s => s.replaceAll('`', '').trim()).filter(s => s.length > 0);
}

function natureSpecsOf(table) {
  if (!isPlainObject(table)) return [];
  const root = isPlainObject(table.natures) ? table.natures : table;
  return Object.entries(root).filter(([key, spec]) =>
    key !== 'v' && isPlainObject(spec) && (Array.isArray(spec.categories) || Array.isArray(spec.skills)));
}

function classifySingleItem(item, specs) {
  if (!item || typeof item !== 'object' || typeof item.category !== 'string') return 'neutral';
  const category = item.category.trim();
  const skills = parseLoadoutSkills(extractFirstLoadout(typeof item.prompt === 'string' ? item.prompt : ''));
  const matched = new Set();
  for (const [name, spec] of specs) {
    const cats = new Set(spec.categories ?? []);
    const skillSet = new Set(spec.skills ?? []);
    if ((category && cats.has(category)) || (skills && skills.some(s => skillSet.has(s)))) matched.add(name);
  }
  if (matched.size === 0) return 'neutral';
  return matched.size === 1 ? [...matched][0] : 'mixed';
}

export function classifyNature(taskArgs, table) {
  if (!taskArgs || typeof taskArgs !== 'object') return 'neutral';
  const specs = natureSpecsOf(table);
  if (specs.length === 0) return 'neutral';
  const items = Array.isArray(taskArgs.tasks) ? taskArgs.tasks : [taskArgs];
  const matched = new Set();
  for (const item of items) {
    const n = classifySingleItem(item, specs);
    if (n === 'mixed') return 'mixed';
    if (n !== 'neutral') matched.add(n);
    if (matched.size > 1) return 'mixed';
  }
  return matched.size === 1 ? [...matched][0] : 'neutral';
}

export function pickProfileForAdvisor(table, pick) {
  if (!isPlainObject(table) || typeof pick !== 'string' || pick.length === 0) return null;
  const profiles = table.profiles;
  if (!isPlainObject(profiles)) return null;
  const isPinned = name => Object.hasOwn(profiles, name) && typeof profiles[name]?.model === 'string';
  const spec = Object.hasOwn(PICK_FAMILIES, pick) ? PICK_FAMILIES[pick] : null;
  if (spec) {
    const fits = name => isPinned(name) && profileModelFamily(profiles[name].model) === spec.family;
    return spec.names.find(fits) ?? null;
  }
  return isPinned(pick) ? pick : null;
}

const formatAdvisor = (table, profile, source, reason) => ({
  profile,
  model: table.profiles?.[profile]?.model ?? null,
  source,
  reason,
});

function resolveMainPick(table, mainPick) {
  if (mainPick === undefined || mainPick === null) return null;
  const picked = pickProfileForAdvisor(table, mainPick);
  return picked
    ? formatAdvisor(table, picked, 'main_pick', `main:${mainPick}`)
    : { profile: null, model: null, source: 'main_pick', reason: 'advisor_unavailable' };
}

function resolveByAgent(table, driver, kind) {
  if (typeof driver !== 'string' || !hasOwn(table.by_agent, driver)) return null;
  const p = table.by_agent[driver]?.[kind];
  return typeof p === 'string' && hasOwn(table.profiles, p) ? formatAdvisor(table, p, 'by_agent', `${driver}:${kind}`) : null;
}

export function resolveAdvisorV1({ kind, mainFamily, mainModel, driver, nature, mainPick, table }) {
  if (!isPlainObject(table)) return { profile: null, model: null, source: 'legacy', reason: 'table_absent' };
  const picked = resolveMainPick(table, mainPick);
  if (picked) return picked;
  const v1Nature = hasOwn(V2_TO_V1_NATURE, nature) ? V2_TO_V1_NATURE[nature] : nature;
  if ((v1Nature === 'design' || v1Nature === 'lowlevel') && hasOwn(table.by_nature, v1Nature)) {
    const p = table.by_nature[v1Nature];
    if (hasOwn(table.profiles, p)) return formatAdvisor(table, p, 'by_nature', v1Nature);
  }
  const byAgent = resolveByAgent(table, driver, kind);
  if (byAgent) return byAgent;
  const effectiveFamily = mainFamily ?? familyOf(mainModel);
  if (FAMILIES_V1.includes(effectiveFamily) && hasOwn(table.by_family, effectiveFamily) &&
      table.by_family[effectiveFamily]?.[kind]) {
    const p = table.by_family[effectiveFamily][kind];
    if (hasOwn(table.profiles, p)) return formatAdvisor(table, p, 'by_family', `${effectiveFamily}:${kind}`);
  }
  return { profile: null, model: null, source: 'legacy', reason: effectiveFamily === 'unknown' ? 'family_unknown' : 'fallback' };
}

export function resolveAdvisorV2({ kind, mainFamily, mainModel, driver, nature, mainPick, escalation, table }) {
  if (!isPlainObject(table)) return { profile: null, model: null, source: 'legacy', reason: 'table_absent' };
  const picked = resolveMainPick(table, mainPick);
  if (picked) return picked;
  const escRule = table.escalation?.after_work_recurrence;
  if (kind === 'work' && isPlainObject(escRule) && escalation) {
    const eligible = escalation === true || escalation.eligible === true;
    const priorProfile = isPlainObject(escalation) ? escalation.priorProfile : undefined;
    const fromOk = priorProfile === undefined ||
      (Array.isArray(escRule.from_profiles) && escRule.from_profiles.includes(priorProfile));
    if (eligible && fromOk && hasOwn(table.profiles, escRule.to)) {
      const reason = isPlainObject(escalation) && typeof escalation.reason === 'string'
        ? escalation.reason : 'after_work_recurrence';
      return formatAdvisor(table, escRule.to, 'escalation', reason);
    }
  }
  if (kind === 'work' && typeof nature === 'string' && nature !== 'neutral' && nature !== 'mixed' &&
      hasOwn(table.by_nature, nature)) {
    const p = table.by_nature[nature];
    if (hasOwn(table.profiles, p)) return formatAdvisor(table, p, 'by_nature', nature);
  }
  const byAgent = resolveByAgent(table, driver, kind);
  if (byAgent) return byAgent;
  const resolvedFamily = mainModel !== undefined
    ? driverFamilyOf(mainModel)
    : (typeof mainFamily === 'string' && mainFamily.length > 0 ? mainFamily : 'unknown');
  if (FAMILIES_V2.includes(resolvedFamily)) {
    const familyKey = hasOwn(table.by_family, resolvedFamily) ? resolvedFamily : 'other';
    const p = hasOwn(table.by_family, familyKey) ? table.by_family[familyKey]?.[kind] : null;
    if (typeof p === 'string' && hasOwn(table.profiles, p)) {
      return formatAdvisor(table, p, 'by_family', `${familyKey}:${kind}`);
    }
  }
  return { profile: null, model: null, source: 'legacy', reason: resolvedFamily === 'unknown' ? 'family_unknown' : 'fallback' };
}

export function resolveAdvisor(input) {
  if (!isPlainObject(input?.table)) return { profile: null, model: null, source: 'legacy', reason: 'table_absent' };
  return input.table.v === 1 ? resolveAdvisorV1(input) : resolveAdvisorV2(input);
}
