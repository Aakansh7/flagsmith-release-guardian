# Flagsmith Release Guardian

An integrated developer release-engineering platform for the **WeMakeDevs Flagsmith Hackathon** combining all four hackathon tracks against one self-hosted Flagsmith OSS instance (`http://localhost:8000`) and one unified console (`http://localhost:3000`).

> **Immutable Production Guarantee:** All experiments, synthetic traffic, CLI mutations, and rollouts/rollbacks are strictly locked to **Development**. Any mutation targeting `Production` is rejected with `PRODUCTION_SAFETY_LOCK`, even with human approval.

---

## Tracks & Modules

1. **ExperimentLab (`apps/experiment-lab`) — Track 1: Test Something Real**
   - **FlagMart Checkout** A/B storefront evaluating `checkout_experience` (`control` vs `express_one_click`) via `@flagsmith/nodejs` (`getExperimentFlag()` + `trackEvent('checkout_completed')`).
   - Separates **Real User Traffic** (`real_user` interactive checkouts) from **Simulated Traffic** (`simulated` 100-session batch generator + error regression spike toggle) in console session counters and event logs, while streaming real exposure and conversion events to Flagsmith's local PostgreSQL warehouse.
   - Displays live Development allocation weights (`flagsmith flag get`), Flagsmith Bayesian inference (`lift`, 95% credible interval, `chance_to_win`), and historical completed-experiment notices without auto-starting runs on page load.

2. **FlagPilot (`packages/flag-pilot`) — Track 2: AI Agents & Feature Flags**
   - Evidence-gated release advisor using optional **Gemini API** (`GEMINI_API_KEY`, when set) to polish summary/rationale wording, with a **deterministic rule-based fallback** controlling all release decisions.
   - Enforces **7 strict rollout gates** (`status === 'running'`, `control >= 30`, `express_one_click >= 30`, `chanceToWin >= 0.90`, `bayesianLift > 0`, `localVariantErrors === 0`, clean regression guardrails), explicit `EXPERIMENT_COMPLETED` and `HOLD_AND_COLLECT_DATA` non-mutating states, payload validation (`INVALID_ROLLOUT_PAYLOAD`), **mandatory human approval (`HUMAN_APPROVAL_REQUIRED`)**, and post-execution verification (`flagsmith flag get` + `flagsmith eval --identity stable_smoke_user_01`).

3. **DevKit (`packages/devkit`) — Track 3: Build on Open Source Flagsmith**
   - **Health Doctor (`npm.cmd run devkit:doctor`):** Checks `.env` keys, Flagsmith `/health`, Go v2 CLI auth, Development PostgreSQL warehouse connectivity, `checkout_experience` readiness, and Production lock.
   - **Stale Flag Scanner (`npm.cmd run devkit:scan`):** Scans `apps/`, `packages/`, and `scripts/` for SDK/CLI references (inline literals and simple same-file constants; unresolved dynamic calls trigger `NEEDS_REVIEW`), reads both Development and read-only Production flag states plus newest experiments, and conservatively classifies flags (`HEALTHY_EXPERIMENT`, `ACTIVE_CODE_REFERENCE`, `PRODUCTION_DEPENDENCY`, `NEEDS_REVIEW`, `CANDIDATE_CLEANUP`).
   - **Audit Webhook Receiver (`POST /api/devkit/webhooks/flagsmith`):** Enforces constant-time `X-Flagsmith-Signature` HMAC-SHA256 verification (HTTP `401` on missing/malformed/invalid signatures, never stored) when `DEVKIT_WEBHOOK_SECRET` is set, or runs in explicitly labeled unauthenticated local dev mode otherwise, combined with FlagPilot governance logs.

4. **Release Guardian Skill (`skills/flagsmith-release-guardian`) — Track 4: Flagsmith Agent Skill**
   - Authored in this repository per [agentskills.io/specification](https://agentskills.io/specification).
   - Includes [SKILL.md](skills/flagsmith-release-guardian/SKILL.md), [cli-cheatsheet.md](skills/flagsmith-release-guardian/references/cli-cheatsheet.md), [safety-checklist.md](skills/flagsmith-release-guardian/references/safety-checklist.md), [preflight.mjs](skills/flagsmith-release-guardian/scripts/preflight.mjs), and [scan-stale-flags.mjs](skills/flagsmith-release-guardian/scripts/scan-stale-flags.mjs).

---

## Architecture

```text
Self-Hosted Flagsmith OSS (Docker Compose :8000)
  ├── postgres (state + local experimentation warehouse)
  ├── migrate-db (one-shot Django migrations)
  ├── flagsmith (API + Dashboard UI + POST /api/v1/events/)
  └── flagsmith_processor (Bayesian compute + async tasks)
        ▲                 ▲                    ▲
        │ SDK + Events    │ CLI (--json) + API │ Audit / Doctor / Scan
┌───────┴────────┐ ┌──────┴──────────┐ ┌───────┴─────────┐
│ ExperimentLab  │ │   FlagPilot     │ │     DevKit      │
│ (Track 1)      │ │   (Track 2)     │ │    (Track 3)    │
└───────┬────────┘ └──────┬──────────┘ └───────┬─────────┘
        └─────────────────┴────────────────────┘
                          ▼
         Unified Web Console (http://localhost:3000)
     + Release Guardian Agent Skill (skills/, Track 4)
```

---

## Fresh-Clone Prerequisites & Quick Start (Windows PowerShell & macOS/Linux)

> **Windows PowerShell Note:** If your PowerShell execution policy blocks `npm.ps1`, use `npm.cmd` (shown below; on macOS/Linux use `npm`).

### 1. Install Prerequisites
- **Docker Desktop** (running), **Node.js 20+**, **Git**, and **Flagsmith Go v2 CLI**:
  - Windows PowerShell:
    ```powershell
    irm https://raw.githubusercontent.com/Flagsmith/flagsmith-cli/main/install.ps1 | iex
    ```
    *Note:* On Windows this installs to `%USERPROFILE%\.local\bin\flagsmith.exe`. Open a new PowerShell window or add `%USERPROFILE%\.local\bin` to your user `PATH` so `flagsmith` resolves directly in manual terminal commands (Node scripts also auto-detect this path).
  - macOS / Linux:
    ```bash
    curl -fsSL https://get.flagsmith.com | sh
    ```

### 2. Create Local `.env` First (Never Commit `.env`)
Copy `.env.example` before starting Docker so Docker Compose picks up your local Postgres/Django secrets on initial boot:
- Windows PowerShell:
  ```powershell
  Copy-Item .env.example .env
  ```
- macOS / Linux:
  ```bash
  cp .env.example .env
  ```
Review `FLAGSMITH_POSTGRES_PASSWORD` and `FLAGSMITH_DJANGO_SECRET_KEY` in `.env` before booting Docker.

### 3. Install Dependencies & Start Self-Hosted Flagsmith
- Windows PowerShell:
  ```powershell
  npm.cmd install
  npm.cmd run flagsmith:up
  ```
- macOS / Linux:
  ```bash
  npm install
  npm run flagsmith:up
  ```
Wait for migrations and services (`docker compose -f infra/flagsmith/docker-compose.yml ps`), then verify `http://localhost:8000` is up.

### 4. Configure Flagsmith Project, Keys, Warehouse & `checkout_experience`
1. Open **`http://localhost:8000`** and create your initial Admin account + Organisation.
2. Create a Project (default ID is `1`, visible in the URL `/project/1/...` -> set `FLAGSMITH_PROJECT_ID=1` in `.env`) with **`Development`** and **`Production`** environments.
3. Understand the key distinction and copy values into `.env` (**never commit `.env`**):
   - **`FLAGSMITH_API_KEY` (Organisation API Key):** Found under **Organisation Settings -> API Keys**. Admin/Management credential used by `FlagsmithAdminClient` and CLI.
   - **`FLAGSMITH_DEV_ENVIRONMENT_KEY` / `FLAGSMITH_PROD_ENVIRONMENT_KEY` (SDK Environment Keys):** Found under each environment's **Environment Settings -> API Keys** (`Server-side` or `Client-side` key). Only `Development` is ever mutated; `Production` stays strictly read-only.
   - **Optional `GEMINI_API_KEY`:** Omit to use deterministic fallback reasoning.
   - **Optional `DEVKIT_WEBHOOK_SECRET`:** Set to enforce HMAC-SHA256 `X-Flagsmith-Signature` checks on `/api/devkit/webhooks/flagsmith`; omit for unauthenticated local dev mode.
   - **Manual Terminal CLI Auth (`FLAGSMITH_API_KEY_localhost_8000`):** Flagsmith Go v2 CLI scopes `FLAGSMITH_API_KEY` to cloud hosts, so direct CLI commands targeting `--api-url http://localhost:8000` require setting `$env:FLAGSMITH_API_KEY_localhost_8000="<org_api_key>"` in your shell (`export FLAGSMITH_API_KEY_localhost_8000=...` on bash).
4. **Enable Postgres Analytics Warehouse:** In Flagsmith UI go to **Development -> Environment Settings -> Warehouse**, choose **Flagsmith database**, and save.
5. **Create `checkout_experience` with a Keyed `express_one_click` Variant:**
   - Using Flagsmith v2 CLI (recommended so the variant `--key` is set cleanly for exposure tracking):
     ```powershell
     $env:FLAGSMITH_API_KEY_localhost_8000 = "<your_organisation_api_key>"
     flagsmith --api-url http://localhost:8000 -p 1 feature create checkout_experience --value control --enabled --description "FlagMart Checkout A/B experiment"
     flagsmith --api-url http://localhost:8000 -p 1 feature variant add checkout_experience --key express_one_click --value express_one_click --weight 50
     ```
   - Or in Flagsmith UI: create feature `checkout_experience` (Multivariate, default value `control`, enabled in Development & Production as `control`) and add a treatment option with **both key and string value** set to `express_one_click` (empty variant keys break experiment exposure reconciliation).

### 5. Run Verification Checks (Read-Only)
Windows PowerShell (replace `npm.cmd` with `npm` on macOS/Linux):
```powershell
npm.cmd run typecheck
npm.cmd run devkit:doctor
npm.cmd run devkit:scan
npm.cmd run test:console
npm.cmd run test:validation
npm.cmd run test:webhook
npm.cmd run test:scanner
npm.cmd run test:skill
```

### 6. Start the Unified Console
```powershell
npm.cmd run console
```
Open **`http://localhost:3000`**.

---

## Complete CLI, Test & Docker Script Reference
*(Use `npm.cmd run <script>` in Windows PowerShell if `npm.ps1` is blocked.)*

- `npm.cmd run console` — Start the unified web console (`http://localhost:3000`)
- `npm.cmd run typecheck` — Strict TypeScript check (`tsc --noEmit`)
- `npm.cmd run devkit:doctor` — Run self-hosted Flagsmith health & lock diagnostics
- `npm.cmd run devkit:scan` — Run conservative stale-flag scan across `apps/`, `packages/`, `scripts/`
- `npm.cmd run flagpilot` — Interactive terminal FlagPilot approval workflow
- `npm.cmd run test:console` — Verify dashboard presenters, 8-view structure, and live read-only `/api/experiment-lab/state`
- `npm.cmd run test:validation` — Test FlagPilot 7-gate rollout rules, payload validation, approval gate, post-eval verification & Production safety lock
- `npm.cmd run test:webhook` — Test DevKit HMAC-SHA256 `401` rejections, payload validation & unauthenticated dev mode
- `npm.cmd run test:scanner` — Test conservative stale-flag classification, Production dependency protection, numeric/expanded IDs & dynamic `NEEDS_REVIEW`
- `npm.cmd run test:skill` — Validate Track 4 `SKILL.md` schema, links, rules, bundled scripts & read-only `flagsmith eval`
- `npm.cmd run flagsmith:up` — Start Docker Compose Flagsmith stack (`-d`)
- `npm.cmd run flagsmith:logs` — Tail Flagsmith & task processor logs (`logs -f --tail=100`)
- `npm.cmd run flagsmith:down` — Stop Flagsmith containers cleanly (preserves named `flagsmith_pgdata` volume unless `-v` is passed)

---

## Honest Modes & Known Limitations

- **Combined Warehouse vs. Session Traffic Separation:** Flagsmith's local PostgreSQL warehouse aggregates all `getExperimentFlag()` / `trackEvent()` calls (`real_user` + `simulated` combined), which Overview accurately labels as **Total Warehouse Exposures** and **Total Warehouse Conversions**. Real-user vs. simulated attribution counters and session logs are tracked in console server memory and reset to `0` on `npm.cmd run console` restart.
- **Gemini AI vs. Deterministic Rules:** `GEMINI_API_KEY` is optional. When configured, Gemini refines proposal `summary` and `rationale` phrasing only—all seven rollout/rollback safety gates remain strictly deterministic and AI cannot alter recommended actions or invent confidence values.
- **Webhook Authentication Modes:** When `DEVKIT_WEBHOOK_SECRET` is configured, `POST /api/devkit/webhooks/flagsmith` enforces constant-time HMAC-SHA256 (`X-Flagsmith-Signature`) and rejects unsigned/invalid requests with `HTTP 401` (including unsigned clicks of the UI **Send Sample Webhook** button). When omitted, it operates in explicitly labeled unauthenticated local development mode.
- **Self-Hosted Flagsmith OSS Constraints:** OSS sets `audit_log_visibility_days=0` (`GET /api/v1/projects/:id/audit/` returns `[]`) and blocks outbound `localhost` webhook URLs via `NoSSRFURLField`, so local audit telemetry comes from direct `POST /api/devkit/webhooks/flagsmith` ingestion and in-process FlagPilot governance records.
- **Ephemeral Console Memory:** Proposals (`Release History`), session counters, and ingested webhook events are stored in Node process memory and clear on console restart (Flagsmith flags, experiments, and warehouse metrics persist in Docker Postgres).
- **Static Scanner Boundaries:** `devkit:scan` uses pattern matching and same-file constant resolution across `.ts`/`.tsx`/`.js`/`.jsx`/`.mjs`/`.cjs` files in `apps/`, `packages/`, and `scripts/`; arbitrary dynamic expressions trigger `NEEDS_REVIEW` and require manual review.

---

## Demo Video Script
See [DEMO_SCRIPT.md](DEMO_SCRIPT.md) for the timed **2m 45s** walkthrough covering all four tracks.
