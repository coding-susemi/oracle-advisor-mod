# Oracle advisor generation-000008 rollout runbook

Status: **staging-only / live cutover owner-approval gated**. Do not execute any
live cutover command against `C:/Users/USER/.omo-stable-500/home/.omo/agent`
without separate explicit owner approval in the current session.

## Scope and invariants

- Target live `agentDir`: `C:/Users/USER/.omo-stable-500/home/.omo/agent`
- Target live config: `C:/Users/USER/.omo-stable-500/home/.omo/omo.jsonc`
- Preserved live v1 routing baseline:
  `C:/Users/USER/.omo-stable-500/home/.omo/agent/oracle-advisor/routing.json`
  (expected pre-cutover SHA-256 prefix: `704eba11...`, full recorded at pre-backup:
  `704eba114b45c01705a2286c10c1a8a115eb2aaa0461fa291f08f51f575a89f7`).
- Preserved live Claude advisor model: `dori-google/claude-opus-5-5:high`.
- Retired providers (must be `0` hits in shipped config and `routing.v2.json`):
  `anthropic-subscription`, `antigravity-ocx`, `ollama`, `gpt-6-astra`.
- Coexistence rule: G7 (`generation-000007`) reads v1 `routing.json`; gen8
  (`generation-000008`) reads `routing.v2.json` first and only falls back to
  `routing.json` when `routing.v2.json` is absent. Corrupt `routing.v2.json`
  degrades to `table_invalid` with one warning and zero silent v1 fallback.
- Pre-cutover drift note (observed read-only on `2026-12-30` during Todo 12
  rehearsal): live `generation-000007` currently has 3 hotpatched files whose
  on-disk SHA-256 differs from `oracle-advisor/current.json`:
  `src/auto-atlas.mjs`, `src/extension.mjs`, and `src/seed.mjs`. Because
  `--activate` verifies prior generation hashes against `current.json` and
  fails closed on mismatch, live cutover MUST explicitly account for and back
  up those exact live G7 bytes with owner approval before activation.
- Never edit `omo.jsonc` when policy ranges are already zero-drift covered.
- Never run `--uninstall` during a generation rollback.

## Pre-cutover checklist (read-only)

1. Confirm active lanes (`t1g3`, `t1h1`, `t1h2`, `t1h3`, `t1h6`) are not
   interrupted; staging does not touch the active shim or `current.json`, and
   running processes keep the generation they loaded at startup.
2. Record SHA-256 hashes (do not print or copy file contents) of:
   - `C:/Users/USER/.omo-stable-500/home/.omo/agent/oracle-advisor/current.json`
   - `C:/Users/USER/.omo-stable-500/home/.omo/agent/extensions/omo-oracle-advisor.js`
   - `C:/Users/USER/.omo-stable-500/home/.omo/agent/oracle-advisor/routing.json` (must match `704eba11...`; abort if drifted unexpectedly)
   - `C:/Users/USER/.omo-stable-500/home/.omo/omo.jsonc`
   - `C:/Users/USER/.omo-stable-500/home/.omo/agent/auth.json`
   - `C:/Users/USER/.omo-stable-500/home/.omo/agent/credential-pool-state.json`
3. Verify the worktree/release candidate passes `npm test`, `npm run build`,
   `npm run check`, mock-host `npm run qa`, `node qa/shadow-replay.mjs`, and
   the disposable `agentDir` stage/G7-coexist/activate/rollback rehearsal.
4. Pick a unique backup suffix, e.g. `before-gen8-20261230` (never reuse an
   existing `.bak-<suffix>` because the installer refuses collisions with `wx`).

## Step 1: Zero-collision stage (does NOT switch live sessions)

```sh
node scripts/install.mjs --agent-dir "C:/Users/USER/.omo-stable-500/home/.omo/agent" --stage --backup-suffix before-gen8-20261230 --dry-run
node scripts/install.mjs --agent-dir "C:/Users/USER/.omo-stable-500/home/.omo/agent" --stage --backup-suffix before-gen8-20261230
```

Expected checks after `--stage`:
- `dist/` verified against independent build manifest (detached `dist/` without
  a manifest or verified source tree fails closed with `build_manifest_missing`).
- Policy zero-drift verified with `omo.jsonc` bytes and mtime untouched.
- Exclusive (`wx`) backup written: `oracle-advisor/routing.json.bak-before-gen8-20261230`.
- `oracle-advisor/integration/generation-000008/` staged and hash-verified.
- `oracle-advisor/routing.v2.json` created only if absent (never overwrites an
  existing custom sidecar).
- Live `routing.json`, `extensions/omo-oracle-advisor.js`, and
  `oracle-advisor/current.json` remain byte-identical to G7.

## Step 2: Owner-approved activation (atomic cutover)

Only after explicit owner approval:

```sh
node scripts/install.mjs --agent-dir "C:/Users/USER/.omo-stable-500/home/.omo/agent" --activate generation-000008 --backup-suffix before-gen8-20261230 --dry-run
node scripts/install.mjs --agent-dir "C:/Users/USER/.omo-stable-500/home/.omo/agent" --activate generation-000008 --backup-suffix before-gen8-20261230
```

Expected checks after `--activate`:
- Prior G7 shim and `current.json` exclusively backed up inside
  `oracle-advisor/` with matching SHA-256 recorded in
  `activation-generation-000008-before-gen8-20261230.json`.
- `extensions/omo-oracle-advisor.js` and `oracle-advisor/current.json`
  atomically replaced via same-directory temp-file renames.
- If a double rename fault occurs, the CLI exits `1` and emits
  `recovered: false`, `recoveryError`, `recovery_status: "recovery_failed"`,
  and `state_inconsistent: true`; do NOT proceed until resolved.

## Step 3: Fresh canary verification (owner-approved live QA)

In a **fresh** session only (do not touch active lanes `t1g3`/`t1h1`/`t1h2`/`t1h3`/`t1h6`):
1. Atlas session: auto-opens job, `brief(in_progress)` emits zero completion
   nudges, `<= 3` real consults total, final `finish_intent` fires only after
   all todos and workers finish.
2. Sisyphus session: does NOT auto-open a job (manual `/oracle on` only).
3. Verify `/oracle status` shows valid `routing.v2.json` table state and no
   `oracle_not_readonly` refusal.
4. Re-hash `auth.json` and `credential-pool-state.json` after the canary; any
   SHA-256 change blocks further real-model QA pending owner decision. Do NOT
   overwrite a changed baseline.

## Post-cutover 10-session live GPT-share observation KPI (HOLD)

Status: **HOLD / owner-approval gated** — separate from offline shadow-replay
pass. Do not claim this KPI satisfied until 10 live post-cutover sessions on
`generation-000008` complete under owner approval.

- Receipt isolation: filter exclusively to receipts where
  `generation === "generation-000008"` (never mix G7 receipts).
- Numerator: `model_called === true && advisor in ("astra-high", "astra-xhigh", "gpt")`.
- Denominator: `model_called === true`.
- Target threshold: `<= 25%` GPT share overall.
- Mandatory breakdown: report counts separately for `auto` (`by_nature` /
  `by_agent` / `by_family`), `main_pick`, and `escalation` (plus confirm `0`
  silent failover / fallback model substitutions).

## Step 4: Immediate rollback without `--uninstall`

```sh
node scripts/install.mjs --agent-dir "C:/Users/USER/.omo-stable-500/home/.omo/agent" --rollback generation-000007 --backup-suffix before-gen8-20261230 --dry-run
node scripts/install.mjs --agent-dir "C:/Users/USER/.omo-stable-500/home/.omo/agent" --rollback generation-000007 --backup-suffix before-gen8-20261230
```

Rollback guarantees:
- Requires a matching verified `activation-*.json` record with valid 64-hex
  expected SHA-256 digests matching the on-disk backups (fails closed with
  `rollback_backup_missing` / `rollback_backup_corrupt` otherwise).
- Atomically restores exact G7 `extensions/omo-oracle-advisor.js` and
  `oracle-advisor/current.json` bytes without running `--uninstall` and without
  editing `omo.jsonc`.
- Preserves all generations (`generation-000007`, `generation-000008`), v1
  `routing.json`, `routing.v2.json`, `.bak-*` files, journals, and JSONL logs
  for forensic inspection.
- Confirm SHA-256 parity with pre-cutover backups and verify a fresh host loads
  `generation-000007`.
