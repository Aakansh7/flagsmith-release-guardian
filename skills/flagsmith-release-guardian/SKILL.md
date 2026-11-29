---
name: flagsmith-release-guardian
description: Safe end-to-end Flagsmith release workflow using the Flagsmith CLI and Management API. Use when creating feature flags, running A/B experiments, evaluating rollout or rollback decisions, verifying post-completion flag evaluation, or cleaning up stale flags in Development while keeping Production strictly read-only.
license: MIT
compatibility: Requires Flagsmith Go v2 CLI (flagsmith), Node.js 20+, and git. Supports self-hosted Flagsmith OSS and Flagsmith Cloud.
metadata:
  author: Flagsmith Release Guardian
  version: "1.1.0"
  track: toggle-wars-track-4
---

# Flagsmith Release Guardian Skill

Guide coding agents through a **safe, end-to-end, token-efficient** Flagsmith feature lifecycle — from flag creation and A/B experimentation through evidence-gated rollout or rollback, post-completion evaluation checks, and stale-flag cleanup.

## Hard Safety & Token-Efficiency Rules

1. **Production is strictly immutable:** **NEVER** create, modify, enable, disable, roll out, roll back, or delete anything in `Production`, **even if a human approves**. Only `Development` mutations are permitted; treat `Production` as read-only (`flag list` / `flag get` inspection only).
2. **Mandatory human approval for Development mutations:** Always preview the exact redacted CLI/API command, target environment (`Development`), and rollback plan, and require explicit human approval before executing any mutation or deletion.
3. **Never expose secrets:** Never print, log, or commit `FLAGSMITH_API_KEY`, `FLAGSMITH_API_KEY_<host>`, or SDK environment keys. Load them from `.env` (gitignored).
4. **Stay token-efficient:** Use `--json` with `--jq` on `flagsmith` CLI commands to select only required fields.
5. **Self-hosted CLI env rule:** For `--api-url http://localhost:8000`, the v2 CLI ignores `FLAGSMITH_API_KEY` and requires `FLAGSMITH_API_KEY_localhost_8000` (and `--sdk-api-url http://localhost:8000` for `evaluate`).

See [references/cli-cheatsheet.md](references/cli-cheatsheet.md) and [references/safety-checklist.md](references/safety-checklist.md) for exact commands and verification checklists.

---

## Workflow

### Step 1: Pre-Flight Context Check
Run [scripts/preflight.mjs](scripts/preflight.mjs):
```bash
node skills/flagsmith-release-guardian/scripts/preflight.mjs
```
Confirm `flagsmith` v2 CLI is installed, Flagsmith `/health` returns `200`, `Development` key is configured, and `productionLocked: true` is enforced.

### Step 2: Create or Inspect Flag & Multivariate Variants (Development)
Inspect existing flags concisely before creating (`--api-url` uses base URL without `/api/v1/`):
```bash
flagsmith --api-url http://localhost:8000 -p "$FLAGSMITH_PROJECT_ID" -e "$FLAGSMITH_DEV_ENVIRONMENT_KEY" --json --jq '[.[] | {feature, enabled, value, type}]' flag list
```
For A/B experiments, keep Flagsmith's reserved `"control"` baseline as the default value (`100 - sum(variant weights)`) and add **keyed** treatment variant(s) (`--key` must be non-null for exposure reconciliation and Bayesian stats).

### Step 3: Instrument App Safely
- Evaluate experiment flags per persistent user identifier via `getExperimentFlag(featureName, identifier, traits)`.
- Enable SDK event ingestion (`enableEvents: true`, and `eventsApiUrl: "http://localhost:8000/api/"` for self-hosted Flagsmith).
- Tag `traffic_source` (`real_user` vs `simulated`) so synthetic traffic is never confused with real user traffic.
- Track conversions via `trackEvent(metricEventName, { identifier, value })`.

### Step 4: Evaluate Experiment & Recommend Action (Human Gate)
Inspect live flag state, experiment results, and error telemetry. Never invent confidence or recommend rollout from empirical lift alone — require **all** gates:
- **EXPERIMENT_COMPLETED**: If the experiment status is already `completed`, do not recommend another rollout or completion; instruct starting a new experiment first.
- **ROLLBACK_TO_CONTROL** (or `flag disable` in `Development`): Triggered immediately on a running experiment if a regression or error spike occurs (`localVariantErrors >= 3` or `localErrorRate >= 0.25`).
- **ROLLOUT_WINNER** (in `Development` only): Requires **all conditions**:
  1. Experiment status is `running`,
  2. Sufficient sample size (`control >= 30` AND `variant >= 30` exposures),
  3. Conversion evidence (`chance_to_win >= 90%` AND strictly positive Bayesian lift), and
  4. Regression check passing (`localVariantErrors === 0` and no active regression guardrails).
- **HOLD_AND_COLLECT_DATA**: Recommended whenever any rollout gate above is missing or incomplete, stating exact missing requirements (zero mutations).

Present the exact redacted payload and wait for explicit human approval before executing any `Development` mutation.

### Step 5: Post-Completion Verification
Immediately after completing an experiment or executing a `Development` rollout/rollback, fail if either check mismatches:
1. Verify the updated flag configuration: `flagsmith --json flag get <feature>`.
2. Evaluate the winning variant for a **stable test identity** in `Development` via SDK evaluation:
```bash
flagsmith eval <feature> --api-url http://localhost:8000 --sdk-api-url http://localhost:8000 -p "$FLAGSMITH_PROJECT_ID" -e "$FLAGSMITH_DEV_ENVIRONMENT_KEY" --identity stable_smoke_user_01 --json
```

### Step 6: Stale-Flag Cleanup (Conservative Gates + Human Approval)
Run [scripts/scan-stale-flags.mjs](scripts/scan-stale-flags.mjs):
```bash
node skills/flagsmith-release-guardian/scripts/scan-stale-flags.mjs
```
Scanner checks `apps/`, `packages/`, and `scripts/` (inline literals + simple same-file constants; dynamic calls trigger `NEEDS_REVIEW`). Classifications: `HEALTHY_EXPERIMENT`, `ACTIVE_CODE_REFERENCE`, `PRODUCTION_DEPENDENCY`, `NEEDS_REVIEW`, and `CANDIDATE_CLEANUP`.
`CANDIDATE_CLEANUP` is allowed **only** when zero code references exist, no active experiment exists, no Production dependency exists, and both Development and read-only Production lookups succeed. Verify **all five gates** before deleting/archiving in `Development`:
1. **Reference check:** Zero code or unresolved dynamic references remain in `apps/`, `packages/`, or `scripts/`.
2. **Environment check:** `Development` and read-only `Production` states verified with no Production dependency (never delete in `Production`).
3. **Experiment check:** Zero `running` or `paused` experiments remain on the feature (`completed` alone never permits cleanup).
4. **Tests & diff:** `npm run typecheck`, validation tests, and `git diff` pass cleanly.
5. **Explicit human approval:** Confirmed by a human reviewer before archiving/deleting in `Development`.
