# Flagsmith Release Safety Checklist

## Immutable Production Policy
- [ ] Confirmed target environment is **Development** (`Production` must NEVER be mutated, even with human approval).
- [ ] Secrets are loaded from `.env` and `.env` is verified in `.gitignore` (`git check-ignore -v .env`).
- [ ] Multivariate baseline uses default `"control"`, and all treatment variants have explicit non-null `--key` values.

## Before Recommending or Executing Rollout / Rollback (Development Only)
- [ ] Inspected live flag state (`flagsmith --json flag get <feature>`).
- [ ] Verified sufficient sample size (`control >= 30` and `variant >= 30` exposures) before recommending `ROLLOUT_WINNER`.
- [ ] Verified conversion evidence (`chance_to_win >= 90%` and positive lift) AND regression/error-rate guardrails (`localVariantErrors` within threshold).
- [ ] Recommended `HOLD_AND_COLLECT_DATA` if sample size, conversion evidence, or regression checks are incomplete.
- [ ] Previewed exact redacted command/payload and obtained explicit human approval before executing in `Development`.

## Post-Completion Verification
- [ ] Re-checked feature flag state in `Development` via `flagsmith --api-url http://localhost:8000 -p "$FLAGSMITH_PROJECT_ID" -e "$FLAGSMITH_DEV_ENVIRONMENT_KEY" --json flag get <feature>`.
- [ ] Evaluated the winning variant for a stable test identity via `flagsmith eval <feature> --api-url http://localhost:8000 --sdk-api-url http://localhost:8000 -p "$FLAGSMITH_PROJECT_ID" -e "$FLAGSMITH_DEV_ENVIRONMENT_KEY" --identity stable_smoke_user_01 --json`.

## Before Stale-Flag Cleanup (Development Only)
- [ ] Codebase reference check passed (`node skills/flagsmith-release-guardian/scripts/scan-stale-flags.mjs`).
- [ ] Environment check passed (`Development` and read-only `Production` states verified).
- [ ] Experiment check passed (status is `completed` or inactive; zero `running`/`paused` experiments).
- [ ] Automated checks passed (`npm run typecheck`, `npm run test:validation`) and `git diff` reviewed.
- [ ] Explicit human approval obtained before removing code branches or deleting/archiving in `Development`.
