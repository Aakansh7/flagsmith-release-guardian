# Flagsmith Release Guardian — Under-3-Minute Demo Script (Target: 2m 45s)

> **Before Recording:** Ensure Docker Flagsmith (`http://localhost:8000`) is running, start `npm run console` in a terminal, and open two browser tabs: `http://localhost:3000` (Unified Console) and `http://localhost:8000` (Flagsmith Dashboard).

---

### 0:00 – 0:25 | Intro & Safe Scope Overview
- **Show:** `http://localhost:8000` (Self-hosted Flagsmith OSS + PostgreSQL warehouse) and switch to `http://localhost:3000` (**Overview**). Point out the topbar **Flagsmith Connected**, **AI: Deterministic Fallback** (or **AI: Gemini Active**), and **Dev Only · Prod Read-Only Locked** chips plus the 4-stage pipeline strip and static sidebar scope cards (**Project #1 · Release Guardian**, **Development Writable w/ Approval**, **Production Read-Only Locked**).
- **Narration:** *"Flagsmith Release Guardian integrates all four hackathon tracks against one self-hosted Flagsmith instance. Mutations are locked strictly to Development—Production is permanently read-only."*

### 0:25 – 1:15 | Track 1: Experiments (`ExperimentLab` — FlagMart Checkout)
- **Action:** Navigate to **Experiments** in the sidebar:
  1. If the lifecycle banner shows a completed historical experiment, explain that it is preserved read-only and click **Start Clean Experiment** to launch a new 50/50 split in Development.
  2. Click **New User** and **Load Checkout**, then click **Complete One-Click Purchase (\$79.00)** or **Complete Standard Order (\$74.00)** so **Real Exposures** and **Real Conversions** increment (`real_user`).
  3. Click **Simulate 100 Sessions** and **Refresh Bayesian Results**.
- **Show:** Distinct **Real User Traffic** vs **Simulated Traffic** counters, **Live Session Event Stream** (`REAL` vs `SIM` tags), **Live Allocation & Start** (actual Flagsmith weights), and **Bayesian Interpretation** (**Chance to Win**, **Conversion Lift**, **95% Credible Int.**, **Sample Size (N)**). Point out that **Overview** displays **Total Warehouse Exposures** and **Total Warehouse Conversions** as combined Flagsmith warehouse metrics alongside session attribution.
- **Narration:** *"Real customer checkouts and tagged synthetic sessions both stream through `@flagsmith/nodejs` `getExperimentFlag()` and `trackEvent()` into Flagsmith's Postgres warehouse, while keeping real and simulated telemetry explicitly separated."*

### 1:15 – 2:05 | Track 2: Release Agent (`FlagPilot` + Human Approval Gate)
- **Action:**
  1. Toggle **Simulate Express Checkout Error Spike** ON and run **Simulate 100 Sessions** so `express_one_click` hits the regression guardrail.
  2. Navigate to **Release Agent** and click **Analyze Experiment**.
  3. Show the **AI Provider** status (**Not Set (Deterministic Fallback)** unless `GEMINI_API_KEY` is configured in `.env`, in which case Gemini API formats the summary/rationale), the **Supporting Evidence**, and the redacted planned API command (`[REDACTED_DEV_ENV_KEY]`).
  4. Click **Approve & Execute** -> review the confirmation modal (**Confirm Development Mutation**) -> click **Confirm & Execute in Development** -> inspect **APPROVED · EXECUTED** / **COMPLETED** and the **Post-Execution Verification (Development)** (`flagsmith flag get` + `flagsmith eval` on `stable_smoke_user_01`).
- **Narration:** *"FlagPilot enforces all seven rollout safety gates—requiring running status, 30+ exposures per arm, >= 90% chance-to-win, positive lift, zero errors, and clean guardrails—and refuses any mutation without explicit human approval."*

### 2:05 – 2:30 | Track 3: Developer Tools (`Health`, `Flag Scanner`, `Audit`)
- **Action:**
  1. Open **Health** -> click **Run Diagnostics** (verifies `.env`, `/health`, Go v2 CLI auth, Postgres warehouse, and lock checks).
  2. Open **Flag Scanner** -> click **Scan Feature Flags** (`ACTIVE_CODE_REFERENCE` / `PRODUCTION_DEPENDENCY` / `CANDIDATE_CLEANUP` / `NEEDS_REVIEW` + scanner limitations).
  3. Open **Audit** -> show FlagPilot governance records and **HMAC Auth** status (`HMAC-SHA256 Enforced` when `DEVKIT_WEBHOOK_SECRET` is set, or explicit `Unauthenticated Dev Mode`).
- **Narration:** *"DevKit provides live infrastructure diagnostics, conservative stale-flag detection across `apps/`, `packages/`, and `scripts/` with read-only Production safety checks, and an HMAC-hardened webhook audit sink."*

### 2:30 – 2:45 | Track 4: Agent Skill & Verification Wrap-Up
- **Show:** Click **Agent Skill** in the console (`skills/flagsmith-release-guardian/`), and in a terminal run `npm run test:skill` (or `node skills/flagsmith-release-guardian/scripts/scan-stale-flags.mjs`).
- **Narration:** *"Track 4 packages the entire safe release workflow—preflight, instrumentation, evidence gates, identity evaluation, and five-gate cleanup—as an `agentskills.io`-compliant Skill."*
