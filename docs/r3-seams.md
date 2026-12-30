# R3 Seam Contracts

This document formalizes the runtime seam contracts introduced by R3 for the PiOMO Oracle Advisor mod.
It specifies the interfaces, schemas, rules, and invariants across driver inspection (J1), advisor routing (J2), task nature classification (J11), auto-job lifecycle (J3), status hub publishing, accounting receipt fields, status reporting, and installer lifecycle.

---

## 1. J1 Driver Entry Contract (Must have 5)

### 1.1 Custom Session Entry
Primary-agents writes identity entries to the session branch. The advisor reads them via `readDriver(branch)` to identify the active driver agent without importing external packages.

- **Entry Type:** `custom`
- **Custom Type:** `primary-agent/v1`
- **Schema Version:** `1`
- **Valid Agent IDs:** `sisyphus`, `hephaestus`, `prometheus`, `atlas`

```json
{
  "type": "custom",
  "customType": "primary-agent/v1",
  "data": {
    "schemaVersion": 1,
    "agentId": "atlas"
  }
}
```

### 1.2 Inspection Rules
1. `readDriver(branch)` scans the entries on `branch` in reverse chronological order (newest to oldest).
2. The first valid entry where:
   - `entry.type === 'custom'`
   - `entry.customType === 'primary-agent/v1'`
   - `entry.data` is an object with `schemaVersion === 1`
   - `entry.data.agentId` is one of `sisyphus`, `hephaestus`, `prometheus`, `atlas`
   is returned as `{ schemaVersion: 1, agentId }`.
3. If no entry matches, or if all entries are malformed (e.g. unknown agent ID, wrong schema version, missing data), `readDriver` returns `null`.
4. The driver entry never supplies a model; model information comes from `ctx.model`.
5. Cached at each non-preview `before_agent_start`.

---

## 2. J2 Routing Table Contract (Must have 2, 3, 11; Gen8 v2)

### 2.1 Schema & Sidecar Precedence (`loadEffectiveRoutingTable`)
- **Paths:** `<agentDir>/oracle-advisor/routing.v2.json` (checked first) then `<agentDir>/oracle-advisor/routing.json` (fallback when `routing.v2.json` is absent), where `<agentDir>` is `SENPI_CODING_AGENT_DIR ?? OMO_CODING_AGENT_DIR`.
- **Read Semantics:** Read synchronously via `loadEffectiveRoutingTable(options)` at each admission and in `/oracle status`. No in-memory cache across turns.
- **Admission Timing:** Decided once inside `oracle_consult.execute` before `consult_admitted` is appended and stored with it; never recomputed for that request. Refused admissions record `advisor: null`.
- **Degradation:**
  - Both files absent (or `<agentDir>` unset): `status: 'table_absent'`, `table_state: 'absent'` -> fallback to legacy dispatch silently.
  - Selected file corrupt or schema-invalid: `status: 'table_invalid'`, `table_state: 'invalid: <reason>'` -> fallback to legacy dispatch plus at most one warning per session (`ctx.ui.notify` / `onWarning`, deduplicated by `notified` Set). When `routing.v2.json` exists and is corrupt/invalid, loader degrades to `table_invalid` and **never** silently falls back to v1 `routing.json`.

### 2.2 Schema Versions (`v: 1` Legacy & `v: 2` Default)
`validateRouting(json)` dispatches by `json.v` to `validateRoutingV1(json)` or `validateRoutingV2(json)`.

- **`v: 1` (100% backwards-compatible):**
  - Top-level keys: `v`, `profiles`, `by_family`, `by_agent`, `by_nature`.
  - Profile names: `^[a-z][a-z0-9-]{0,31}$`.
  - `by_family`: exact keys `claude`, `gpt`, `other`.
  - `by_nature`: exact keys `design`, `lowlevel`.
  - Legacy unpinned `{}` profiles and Gemini models under `family: "other"` or `family: "gemini"` remain valid.
- **`v: 2` (Gen8 3-way frontier schema):**
  - Top-level keys: `v`, `profiles`, `by_family`, `by_agent`, `by_nature`, and optional `escalation`.
  - Profile names: `^[a-z][a-z0-9_-]{0,31}$` (allows hyphenated/underscored names such as `astra-high`, `astra-xhigh`).
  - Profile `family`: required when `model` is set; enum `claude | gemini | gpt | other`. The pinned model segment (matching `(?:provider/)+model[:level]`) must match its declared family (`gemini` for Gemini models, `claude` for Claude, `gpt` for GPT/`o1`/`o3`/`o4`/Codex, `other` for DeepSeek/other models). Omo aliases (e.g. `astra-high`) are rejected as `model` pins.
  - `by_family`: `by_family.other` is required; allowed keys are the 6 driver families `claude`, `gemini_pro`, `gemini_fast`, `gpt`, `deepseek`, `other`. Each entry must contain `{ work, completion }` referencing declared profiles.
  - `by_agent`: keys must be valid agent IDs (`sisyphus`, `hephaestus`, `prometheus`, `atlas`), each `{ work, completion }`.
  - `by_nature`: flexible keys matching `^[a-z][a-z0-9_-]{0,31}$` (excluding reserved outcomes `neutral` and `mixed`), each mapping to a declared profile name.
  - `escalation` (optional): `{ after_work_recurrence?: { from_profiles: string[], to: string } }`, where `from_profiles` is a non-empty array of declared profile names and `to` names a declared profile.

### 2.3 Default Routing Table (`config/routing.default.json`, `v: 2`)
Preserves `dori-google/claude-opus-5-5:high`, removes all retired providers/models (`anthropic-subscription`, `antigravity-ocx`, `ollama`, `gpt-6-astra`), and routes 0% GPT by default on `by_agent`, `by_family`, and `completion` consults. GPT (`astra-high` / `astra-xhigh`) is strictly limited to `work` `visual_ui_3d`, `work` `lowlevel_debug`, explicit `main_pick`, and 1-shot `after_work_recurrence` escalation.

```json
{
  "v": 2,
  "profiles": {
    "claude": { "model": "dori-google/claude-opus-5-5:high", "family": "claude" },
    "neon": { "model": "dori-google/gemini-4-neon:xhigh", "family": "gemini" },
    "astra-high": { "model": "chatgpt-subscription/gpt-6.3-astra:high", "family": "gpt" },
    "astra-xhigh": { "model": "chatgpt-subscription/gpt-6.3-astra:xhigh", "family": "gpt" }
  },
  "by_agent": {
    "atlas": { "work": "claude", "completion": "neon" },
    "sisyphus": { "work": "claude", "completion": "claude" },
    "hephaestus": { "work": "claude", "completion": "neon" }
  },
  "by_family": {
    "gemini_fast": { "work": "claude", "completion": "neon" },
    "gpt": { "work": "claude", "completion": "neon" },
    "deepseek": { "work": "claude", "completion": "neon" },
    "other": { "work": "claude", "completion": "neon" },
    "gemini_pro": { "work": "claude", "completion": "claude" },
    "claude": { "work": "neon", "completion": "neon" }
  },
  "by_nature": {
    "visual_ui_3d": "astra-high",
    "lowlevel_debug": "astra-xhigh",
    "architecture_plan": "neon",
    "code_spec_review": "claude"
  },
  "escalation": {
    "after_work_recurrence": {
      "from_profiles": ["claude", "neon"],
      "to": "astra-xhigh"
    }
  }
}
```

---

## 3. Main Family & Routing Resolution (Must have 2, 4; Gen8 v2)

### 3.1 Family Classifiers (`familyOf` & `driverFamilyOf`)
- **`familyOf(modelId)` (v1 contract, unchanged):** Lower-cased model ID containing `'claude'` -> `'claude'`; starting with `'gpt-'` -> `'gpt'`; empty/absent -> `'unknown'`; everything else (including `'gemini-4-neon'`) -> `'other'`.
- **`driverFamilyOf(model)` (v2 6-family classifier):** Accepts raw model IDs or `provider/model[:level]` pins (extracts segment after last `/` and before `:`, lower-cased):
  - `claude*` -> `'claude'`
  - `deepseek*` -> `'deepseek'` (evaluated before Gemini flash so `deepseek-v4.1-flash` classifies as `'deepseek'`)
  - `gemini-4-neon` / `gemini-*-pro*` -> `'gemini_pro'`
  - `gemini-helium` / `gemini-*-flash*` -> `'gemini_fast'`
  - `gpt-*` / `o1` / `o3` / `o4` / `codex` -> `'gpt'`
  - empty / missing -> `'unknown'`
  - everything else -> `'other'`

### 3.2 Resolution Order
`resolveAdvisor(input)` dispatches to `resolveAdvisorV1` when `table.v === 1` and `resolveAdvisorV2` when `table.v === 2`.

**`v: 2` priority order:**
1. **`main_pick`:** Explicit pick resolved deterministically via `pickProfileForAdvisor(table, mainPick)` (`claude -> claude`, `neon`/`gemini -> neon || gemini`, `astra`/`gpt -> astra-xhigh || astra-high || gpt`, or exact pinned profile name). Unhonourable picks return `{ profile: null, model: null, source: 'main_pick', reason: 'advisor_unavailable' }` without substitution.
2. **Work `escalation`:** Only when `kind === 'work'` and caller passes escalation eligibility (`escalation === true` or `{ eligible: true, priorProfile? }` matching `escalation.after_work_recurrence.from_profiles`). Resolves to `escalation.after_work_recurrence.to` with `source: 'escalation'`.
3. **Work `by_nature`:** Only when `kind === 'work'` and `nature` is non-neutral/non-mixed and matches an own key of `table.by_nature`.
4. **`by_agent`:** Driver agent override `by_agent[driver][kind]`.
5. **`by_family`:** Uses `driverFamilyOf(mainModel)` (or `mainFamily` if `mainModel` is omitted), looking up `by_family[family][kind]` with fallback to `by_family.other[kind]` when a custom v2 table omits that family.
6. **Fallback:** Legacy dispatch (`profile: null, model: null, source: 'legacy'`, `reason: 'family_unknown'` or `'fallback'`).

**`v: 1` compatibility (`resolveAdvisorV1`):**
- Keeps v1 precedence (`main_pick` if passed -> `by_nature` -> `by_agent` -> `by_family` -> legacy fallback).
- Maps v2 nature names `visual_ui_3d -> design` and `lowlevel_debug -> lowlevel` before lookup so v1 tables (including `qa/cases/r3-seams.mjs` `PIN_TABLE`) continue resolving cleanly with v2 `config/task-nature.json`.

---

## 4. J11 Task Nature Classification & Freshness (Must have 6; Gen8 v2)

### 4.1 Nature Config (`config/task-nature.json`, `v: 2`)
Expanded from v1's 2 keys (`design`, `lowlevel`) to 4 disjoint nature keys:
- `visual_ui_3d`: categories `["visual-engineering"]`, skills `["visual-qa", "frontend", "super-stitch", "formframe-3d", "subculture-3d-harness", "motion-graphics-recipes", "ui-visual-qa-dual-oracle"]`
- `lowlevel_debug`: categories `[]`, skills `["debugging", "reverse-engineering", "reverse-engineer-anything", "fast-anything", "fast-optimize", "fast-port", "windows-hang-vs-crash-triage", "native-binary-version-diff", "game-asi-ingame-triage"]`
- `architecture_plan`: categories `["unspecified-high", "ultrabrain"]`, skills `["ulw-plan", "hyperplan", "roadmap-review", "refactor"]`
- `code_spec_review`: categories `["deep"]`, skills `["review-work", "remove-ai-slops", "programming"]`

### 4.2 Classification Rules (`classifyNature`)
Observes lead `task` tool calls (single and batch `tasks[]`) and supports both v1 (`design`/`lowlevel`) and v2 (4-nature or custom) tables.
- **Items with a string `category` only:** Any item lacking a string `category` is ignored and returns `'neutral'`.
- **Skills:** Extracted ONLY from the prompt's `Loadout:` line (Arsenal arming rule):
  - First line whose first non-whitespace token is `Loadout:` (line breaks `\r\n`, `\n`, `\r`, `\u2028`, `\u2029`).
  - Backticks stripped, comma-separated; `Loadout: none` or `Loadout: none - <reason>` yields empty skills.
  - **`load_skills` parameter is explicitly ignored.**
- **Classification:**
  - Every nature key whose `categories` contains `category` or whose `skills` intersects parsed Loadout skills is matched.
  - 0 matches -> `'neutral'`; 1 distinct match across an item or batch -> that nature key; `>= 2` distinct matches -> `'mixed'`.

### 4.3 Freshness Horizons
Nature records are stored in a ring buffer (size 64) per session.
- **Work consult:** Uses the newest record created after `max(session_start, last_owner_input, job_open)`.
- **Completion consult:** Requires uniform non-neutral records since `job_open` (no ring eviction); in v2 routing, `by_nature` is work-only so completion consults route by `by_agent`/`by_family`.

---

## 5. J3 Auto-Job Rules & Ledger Additions (Must have 7, 8)

### 5.1 Trigger & Activation
- Owner input matching `^/(?:skill:)?ulw-execute(?:\s|$)` whose source is the owner (`interactive` or `rpc`; never `extension`) creates a pending auto-run.
- The reconcile handler reads the driver itself with `readDriver(ctx.sessionManager.getBranch())` and is registered before the STOP gate and the nudger, so the oracle rule reaches the first Atlas turn.
- When `readDriver(branch)` observes `atlas` on a non-preview `before_agent_start`, an auto-job opens:
  `job_opened.auto = { run_id, trigger: 'atlas_ulw_execute' }`.
- The pending/active run is rebuilt from the ledger's `auto.run_id` in the `session_start` rebuild, so the first turn after reload does not read as "no run".
- A1 reads `event.reason` (`resume` or `fork`) on `session_start`.
- Owner input matching `^/(?:skill:)?ulw-plan(?:\s|$)` terminates the active auto-run (`plan_request`).
- Commands `/oracle on|off|end` on an auto job set `owner_touched` so J3 never touches it again. `/oracle on` on an active or auto-paused job appends `job_resumed { by: 'owner' }`.
- State transitions notify through `ctx.ui.notify`.

### 5.2 Rules A0–A7
- **A0:** Kill switch (`OMO_ORACLE_AUTO_ATLAS=0`), manual job, or owner-touched job -> no auto-job actions.
- **A1:** First turn after `resume` or `fork` start with an active auto-job -> end it (`session_restarted`), unless a STOP is open or consult is running (wait, as in A5).
- **A2:** Atlas driver + pending/active run + no open job + run ID never used -> open auto-job.
- **A3:** Open auto-job of another run -> end previous (`superseded`), then open new run.
- **A4:** Run ended -> end the auto-job.
- **A5:** Driver is not Atlas or no run active -> pause (`by: 'auto'`), unless a STOP is open or consult is running (wait).
- **A6:** Auto-paused + Atlas driver again + same active run -> resume (`by: 'auto'`).
- **A7:** A manual job exists -> never open a second job.

### 5.3 Ledger Extensions
- `job_opened.auto`: `{ run_id: string, trigger: string }`
- `job_paused`: gains `by: 'auto' | 'owner'` and `reason`
- `job_resumed`: gains `by: 'auto' | 'owner'` and `reason`
- `job_ended`: gains `by: 'auto' | 'owner'` and `reason`
- Old ledger entries replay cleanly as manual jobs without auto fields.
- Reducer tracks: `auto`, `paused_by`, `owner_touched`.

---

## 6. Status Hub Contract (Must have 10)

Exposed globally at `globalThis[Symbol.for('omo.oracle-advisor.status.v1')]`:
```typescript
interface StatusHub {
  v: 1;
  sessions: Record<string, SessionSnapshot>; // Object.create(null) null-prototype object
}

interface SessionSnapshot {
  job_id: string | null;
  status: 'active' | 'paused' | 'closed' | null; // Ledger job status (src/ledger.mjs:14, 160-163)
  gate_state: 'ACTIVE' | 'HELD' | 'HALTED' | 'CLOSED' | null; // STOP gate state (src/ledger.mjs:14, 165, 202, 211)
  auto: { run_id: string } | null;
  consults_remaining: number | null;
  open_stops: number;
  last_advisor: {
    profile: string | null;
    source: string;
  } | null;
}
```
- Replaced on every ledger change with a frozen data-only snapshot.
- A lead session without a job publishes the no-job snapshot:
  `{ job_id: null, status: null, gate_state: null, auto: null, consults_remaining: null, open_stops: 0, last_advisor: null }`
  (which Arsenal renders as `설치됨 · 작업 없음`).
- The existing `globalThis[Symbol.for('omo.oracle-advisor.v1')]` runtime registration remains byte-compatible.

---

## 7. Accounting Receipt Fields (Must have 9)

`RECEIPT_FIELDS` in `src/contracts.mjs` is extended with 8 additional fields:
1. `session_id`
2. `advisor_profile`
3. `advisor_source`
4. `advisor_reason`
5. `driver_agent`
6. `main_family`
7. `task_nature`
8. `auto_run_id`

All consumers across consult (`src/consult.mjs:67`), nudger (`src/nudger.mjs:86`), stop-gate (`src/stop-gate.mjs`), contracts (`src/contracts.mjs:26-32`), test suites, and QA verdicts (`qa/verdict-aux.mjs:502`, `qa/verdict-primary.mjs:374`) are updated in lockstep in Todo 4.

---

## 8. Status Reporting & Installer Seams (Must have 12, 13)

### 8.1 Status Command (Must have 12; Todo 4 scope)
- `/oracle status` (src/commands.mjs:24-48) reports:
  - Table state: `absent | valid | invalid: <reason>`
  - Auto state of the job (`auto.run_id`, `paused_by`, `owner_touched`)
  - Last advisor choice (`profile`, `source`, `reason`)

### 8.2 Installer Lifecycle (Must have 13; Todo 9 scope)
- Installs next generation (`generation-000002` on live dir).
- Writes default `routing.json` only when none exists (existing file preserved byte-for-byte and recorded in manifest with sha256).
- `--uninstall` removes it only after policy drift check passes and only when bytes match installed default.
- `--dry-run` prints actions without writing.
