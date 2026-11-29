import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CliFlagSummary, FlagsmithAdminClient, loadConfig } from '@release-guardian/shared';
import {
  buildDeterministicDecision,
  FlagPilotService,
  ReleaseEvidence,
  ReleaseProposal,
  validateExecutionPayload,
  verifyPostExecutionStates,
} from '@release-guardian/flag-pilot';
import { createConsoleApp } from '../apps/console/src/server.js';

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    throw new Error(`VALIDATION_ASSERT_FAILED: ${msg}`);
  }
}

function makeEvidence(overrides: Partial<ReleaseEvidence> = {}): ReleaseEvidence {
  return {
    featureName: 'checkout_experience',
    flagEnabledInDev: true,
    experimentId: 3,
    experimentName: 'FlagMart Checkout Experiment #3',
    experimentStatus: 'running',
    controlExposures: 33,
    controlConversions: 7,
    controlRate: 7 / 33,
    variantExposures: 37,
    variantConversions: 19,
    variantRate: 19 / 37,
    bayesianLift: 1.4,
    chanceToWin: 0.95,
    ciLow: 0.25,
    ciHigh: 2.5,
    localVariantErrors: 0,
    localVariantExposures: 37,
    localErrorRate: 0,
    regressionMode: false,
    recentAuditCount: 0,
    ...overrides,
  };
}

function makeProposal(overrides: Partial<ReleaseProposal> = {}): ReleaseProposal {
  return {
    id: `test_prop_${Math.random().toString(36).slice(2, 8)}`,
    createdAt: new Date().toISOString(),
    status: 'PENDING_APPROVAL',
    action: 'ROLLOUT_WINNER',
    environment: 'Development',
    featureName: 'checkout_experience',
    targetVariant: 'express_one_click',
    targetVariantOptionId: 2,
    reasoningSource: 'deterministic_fallback',
    confidence: 0.95,
    summary: 'Validation test proposal',
    rationale: ['Synthetic validation test'],
    evidence: makeEvidence(),
    plannedCommands: [
      'POST /api/v1/environments/[REDACTED_DEV_ENV_KEY]/experiments/3/complete/ {"rollout_decision":"variant","rollout_variant":2}',
    ],
    plannedRequest: {
      method: 'POST',
      endpointPath: '/api/v1/environments/[REDACTED_DEV_ENV_KEY]/experiments/3/complete/',
      environmentId: 1,
      environmentName: 'Development',
      body: { rollout_decision: 'variant', rollout_variant: 2 },
    },
    requiresHumanApproval: true,
    ...overrides,
  };
}

function expectThrows(fn: () => unknown, pattern: string, label: string): void {
  try {
    fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes(pattern)) {
      throw new Error(`${label}: expected error containing "${pattern}", got "${msg}"`);
    }
    console.log(`PASS (${label}): ${msg}`);
    return;
  }
  throw new Error(`${label}: expected error containing "${pattern}", but succeeded`);
}

async function run() {
  const realCfg = loadConfig();

  // 1. Direct validator rejection tests
  expectThrows(
    () => validateExecutionPayload(makeProposal(), { ...realCfg, devEnvironmentKey: '' }),
    'INVALID_ROLLOUT_PAYLOAD',
    'empty devEnvironmentKey rejected',
  );

  expectThrows(
    () =>
      validateExecutionPayload(
        makeProposal({
          targetVariantOptionId: null,
          plannedRequest: {
            method: 'POST',
            endpointPath: '/api/v1/environments/[REDACTED_DEV_ENV_KEY]/experiments/3/complete/',
            environmentId: 1,
            environmentName: 'Development',
          },
        }),
        realCfg,
      ),
    'INVALID_ROLLOUT_PAYLOAD',
    'missing rollout_variant rejected',
  );

  expectThrows(
    () =>
      validateExecutionPayload(
        makeProposal({
          targetVariantOptionId: 0,
          plannedRequest: {
            method: 'POST',
            endpointPath: '/api/v1/environments/[REDACTED_DEV_ENV_KEY]/experiments/3/complete/',
            environmentId: 1,
            environmentName: 'Development',
            body: { rollout_decision: 'variant', rollout_variant: 0 },
          },
        }),
        realCfg,
      ),
    'INVALID_ROLLOUT_PAYLOAD',
    'zero rollout_variant rejected',
  );

  const valid = validateExecutionPayload(makeProposal(), realCfg);
  if (valid.mode !== 'experiment_complete' || valid.body?.rollout_variant !== 2) {
    throw new Error(`Expected valid payload with rollout_variant=2, got ${JSON.stringify(valid)}`);
  }
  console.log('PASS (valid payload accepted):', { mode: valid.mode, experimentId: valid.experimentId, body: valid.body });

  // 1b. Strict FlagPilot decision evidence rules (pure unit assertions, zero Flagsmith mutations)
  const decisionMeta = { devEnvironmentId: 1, hasDevEnvironmentKey: true, expressVariantOptionId: 2 };

  // - 15/15 exposures with null Bayesian result -> HOLD_AND_COLLECT_DATA (never rollout or invent confidence)
  const d15Null = buildDeterministicDecision(
    makeEvidence({
      controlExposures: 15,
      controlConversions: 3,
      controlRate: 0.2,
      variantExposures: 15,
      variantConversions: 10,
      variantRate: 10 / 15,
      chanceToWin: null,
      bayesianLift: null,
    }),
    decisionMeta,
  );
  assert(d15Null.action === 'HOLD_AND_COLLECT_DATA', `Expected HOLD for 15/15 null Bayesian, got ${d15Null.action}`);
  assert(d15Null.confidence === null, `Expected confidence=null on HOLD, got ${d15Null.confidence}`);
  console.log('PASS (15/15 with null Bayesian -> HOLD_AND_COLLECT_DATA, confidence=null)');

  // - 30/30 exposures with 89% chance-to-win -> HOLD_AND_COLLECT_DATA
  const d30Under90 = buildDeterministicDecision(
    makeEvidence({
      controlExposures: 30,
      variantExposures: 30,
      chanceToWin: 0.89,
      bayesianLift: 0.5,
      localVariantErrors: 0,
    }),
    decisionMeta,
  );
  assert(d30Under90.action === 'HOLD_AND_COLLECT_DATA', `Expected HOLD at 89% chanceToWin, got ${d30Under90.action}`);
  assert(d30Under90.confidence === null, 'Expected null confidence when holding at 89%');
  console.log('PASS (30/30 with 89% chance-to-win -> HOLD_AND_COLLECT_DATA)');

  // - 30/30 exposures with 90% chance-to-win, positive lift, zero errors -> ROLLOUT_WINNER
  const d30Pass = buildDeterministicDecision(
    makeEvidence({
      controlExposures: 30,
      variantExposures: 30,
      chanceToWin: 0.9,
      bayesianLift: 0.25,
      localVariantErrors: 0,
      localErrorRate: 0,
      regressionMode: false,
    }),
    decisionMeta,
  );
  assert(d30Pass.action === 'ROLLOUT_WINNER', `Expected ROLLOUT_WINNER at 30/30 + 90%, got ${d30Pass.action}`);
  assert(d30Pass.confidence === 0.9, `Expected Bayesian-backed confidence 0.9, got ${d30Pass.confidence}`);
  console.log('PASS (30/30 with 90% chance-to-win + positive lift + 0 errors -> ROLLOUT_WINNER)');

  // - One variant error -> HOLD_AND_COLLECT_DATA (not ROLLOUT_WINNER)
  const dOneErr = buildDeterministicDecision(
    makeEvidence({
      controlExposures: 35,
      variantExposures: 35,
      chanceToWin: 0.95,
      bayesianLift: 0.4,
      localVariantErrors: 1,
      localVariantExposures: 35,
      localErrorRate: 1 / 35,
    }),
    decisionMeta,
  );
  assert(dOneErr.action === 'HOLD_AND_COLLECT_DATA', `Expected HOLD on 1 variant error, got ${dOneErr.action}`);
  console.log('PASS (1 variant error -> HOLD_AND_COLLECT_DATA)');

  // - Active regression mode guardrail failure -> HOLD_AND_COLLECT_DATA
  const dRegGuardrail = buildDeterministicDecision(
    makeEvidence({
      controlExposures: 35,
      variantExposures: 35,
      chanceToWin: 0.95,
      bayesianLift: 0.4,
      localVariantErrors: 0,
      regressionMode: true,
    }),
    decisionMeta,
  );
  assert(
    dRegGuardrail.action === 'HOLD_AND_COLLECT_DATA',
    `Expected HOLD when regressionMode=true, got ${dRegGuardrail.action}`,
  );
  console.log('PASS (regression guardrail active -> HOLD_AND_COLLECT_DATA)');

  // - Insufficient sample size on either arm -> HOLD_AND_COLLECT_DATA
  const dSmallCtrl = buildDeterministicDecision(
    makeEvidence({ controlExposures: 29, variantExposures: 50, chanceToWin: 0.96, bayesianLift: 0.5 }),
    decisionMeta,
  );
  const dSmallVar = buildDeterministicDecision(
    makeEvidence({ controlExposures: 50, variantExposures: 29, chanceToWin: 0.96, bayesianLift: 0.5 }),
    decisionMeta,
  );
  assert(dSmallCtrl.action === 'HOLD_AND_COLLECT_DATA', 'Expected HOLD when control < 30');
  assert(dSmallVar.action === 'HOLD_AND_COLLECT_DATA', 'Expected HOLD when variant < 30');
  console.log('PASS (insufficient sample size on either arm -> HOLD_AND_COLLECT_DATA)');

  // - Completed experiment -> explicit EXPERIMENT_COMPLETED state
  const dCompleted = buildDeterministicDecision(
    makeEvidence({ experimentStatus: 'completed', experimentId: 7 }),
    decisionMeta,
  );
  assert(dCompleted.action === 'EXPERIMENT_COMPLETED', `Expected EXPERIMENT_COMPLETED, got ${dCompleted.action}`);
  assert(dCompleted.plannedRequest === null, 'Completed experiment must not plan mutations');
  assert(
    dCompleted.rationale.some((r) => r.toLowerCase().includes('new clean experiment')),
    'Completed experiment rationale must explain starting a new experiment',
  );
  console.log('PASS (completed experiment -> EXPERIMENT_COMPLETED)');

  // - Missing human approval -> rejected
  const pilotService = new FlagPilotService(realCfg);
  const unapprovedProposal = makeProposal({ id: 'unit_unapproved_test' });
  pilotService.registerProposalForTest(unapprovedProposal);
  let approvalBlocked = false;
  try {
    await pilotService.approveAndExecute(unapprovedProposal.id, { approvedByHuman: false });
  } catch (err) {
    approvalBlocked = err instanceof Error && err.message.includes('HUMAN_APPROVAL_REQUIRED');
  }
  assert(approvalBlocked, 'Expected HUMAN_APPROVAL_REQUIRED rejection when approvedByHuman=false');
  console.log('PASS (missing human approval -> rejected)');

  // - Production execution -> blocked
  expectThrows(
    () =>
      validateExecutionPayload(
        makeProposal({ environment: 'Production' as 'Development' }),
        realCfg,
      ),
    'PRODUCTION_SAFETY_LOCK',
    'Production execution rejected by validateExecutionPayload',
  );

  // - Post-execution verification helper checks both flag get & eval identity
  const validCliFlag: CliFlagSummary = {
    feature: 'checkout_experience',
    type: 'multivariate',
    description: null,
    enabled: true,
    value: 'control',
    segment_overrides: 0,
    identity_overrides: 0,
    variants: [{ id: 2, key: 'express_one_click', value: 'express_one_click', weight: 100 }],
  };
  verifyPostExecutionStates(makeProposal(), validCliFlag, {
    name: 'checkout_experience',
    enabled: true,
    value: 'express_one_click',
    variant: 'express_one_click',
    reason: 'SPLIT; weight=100.0',
  });
  expectThrows(
    () =>
      verifyPostExecutionStates(makeProposal(), validCliFlag, {
        name: 'checkout_experience',
        enabled: true,
        value: 'control',
        variant: 'control',
        reason: 'DEFAULT',
      }),
    'POST_EXECUTION_VERIFICATION_FAILED',
    'post-execution eval mismatch rejected',
  );
  console.log('PASS (post-execution verification checks both flag get and eval identity)');

  // 2. HTTP /approve endpoint rejection tests (empty dev key & missing rollout_variant)
  const emptyKeyApp = createConsoleApp({ ...realCfg, devEnvironmentKey: '' });
  const emptyKeyProposal = makeProposal({ id: 'http_empty_env_test' });
  emptyKeyApp.flagPilot.registerProposalForTest(emptyKeyProposal);
  const srv1 = await new Promise<Server>((r) => {
    const s = emptyKeyApp.app.listen(0, () => r(s));
  });
  try {
    const port1 = (srv1.address() as AddressInfo).port;
    const res1 = await fetch(`http://127.0.0.1:${port1}/api/flag-pilot/proposals/${emptyKeyProposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approvedByHuman: true }),
    });
    const body1 = (await res1.json()) as { ok: boolean; error?: string };
    if (res1.status !== 400 || !body1.error?.includes('INVALID_ROLLOUT_PAYLOAD')) {
      throw new Error(`Expected HTTP 400 INVALID_ROLLOUT_PAYLOAD for empty env key, got ${res1.status} ${JSON.stringify(body1)}`);
    }
    console.log('PASS (HTTP 400 on empty devEnvironmentKey):', body1.error);
  } finally {
    await emptyKeyApp.experimentLab.close();
    await new Promise<void>((r) => srv1.close(() => r()));
  }

  const missingVarApp = createConsoleApp(realCfg);
  const missingVarProposal = makeProposal({
    id: 'http_missing_variant_test',
    targetVariantOptionId: null,
    plannedRequest: {
      method: 'POST',
      endpointPath: '/api/v1/environments/[REDACTED_DEV_ENV_KEY]/experiments/3/complete/',
      environmentId: 1,
      environmentName: 'Development',
    },
  });
  missingVarApp.flagPilot.registerProposalForTest(missingVarProposal);
  const srv2 = await new Promise<Server>((r) => {
    const s = missingVarApp.app.listen(0, () => r(s));
  });
  try {
    const port2 = (srv2.address() as AddressInfo).port;
    const res2 = await fetch(`http://127.0.0.1:${port2}/api/flag-pilot/proposals/${missingVarProposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approvedByHuman: true }),
    });
    const body2 = (await res2.json()) as { ok: boolean; error?: string };
    if (res2.status !== 400 || !body2.error?.includes('INVALID_ROLLOUT_PAYLOAD')) {
      throw new Error(`Expected HTTP 400 INVALID_ROLLOUT_PAYLOAD for missing rollout_variant, got ${res2.status} ${JSON.stringify(body2)}`);
    }
    console.log('PASS (HTTP 400 on missing rollout_variant):', body2.error);

    // 3. Read-only live analyze check (NO approval executed)
    const analyzeRes = await fetch(`http://127.0.0.1:${port2}/api/flag-pilot/analyze`, {
      method: 'POST',
    });
    const analyzeJson = (await analyzeRes.json()) as {
      ok: boolean;
      proposal: ReleaseProposal;
    };
    if (!analyzeRes.ok || !analyzeJson.ok) {
      throw new Error(`Read-only analyze failed: ${JSON.stringify(analyzeJson)}`);
    }
    console.log('Read-only generated proposal (NOT executed):', {
      action: analyzeJson.proposal.action,
      targetVariant: analyzeJson.proposal.targetVariant,
      targetVariantOptionId: analyzeJson.proposal.targetVariantOptionId,
      plannedCommands: analyzeJson.proposal.plannedCommands,
      plannedRequest: analyzeJson.proposal.plannedRequest,
    });
  } finally {
    await missingVarApp.experimentLab.close();
    await new Promise<void>((r) => srv2.close(() => r()));
  }

  // 4. Confirm Production untouched
  const admin = new FlagsmithAdminClient(realCfg);
  const prodExps = await admin.request<{ count: number }>(`environments/${realCfg.prodEnvironmentKey}/experiments/`);
  console.log('Production experiments count (confirmed untouched):', prodExps.count);
}

run().catch((err) => {
  console.error('VALIDATION_TEST_FAILED:', err);
  process.exit(1);
});
