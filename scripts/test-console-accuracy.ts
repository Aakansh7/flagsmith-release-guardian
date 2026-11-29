import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import {
  ExperimentLabService,
  type ExperimentLabAdminPort,
  type ExperimentLabSdkPort,
} from '@release-guardian/experiment-lab';
import { FlagsmithAdminClient, loadConfig } from '@release-guardian/shared';
import { createConsoleApp } from '../apps/console/src/server.js';
import {
  classifyDoctorReport,
  computeOverviewMetrics,
  formatExperimentAllocation,
  formatOverviewHeroResult,
  formatProposalConfidence,
  getExperimentLifecycleNotice,
  getFlagPilotGateChecks,
  getOverviewPipelineSteps,
  getProposalRecommendationSummary,
  getProposalStatusPresentation,
  getScannerClassificationMeta,
  getSimulationControlState,
} from '../apps/console/public/presenters.js';

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    throw new Error(`CONSOLE_ACCURACY_TEST_FAILED: ${msg}`);
  }
}

async function run() {
  // 1. Verify Overview metrics clearly distinguish combined warehouse totals from session-only traffic
  const mockLabCompleted = {
    environment: 'Development',
    experiment: {
      id: 7,
      name: 'FlagMart Checkout Experiment #7',
      status: 'completed',
      rollout_decision: 'variant',
    },
    flagState: {
      feature: 'checkout_experience',
      enabled: true,
      value: 'control',
      variants: [{ id: 2, key: 'express_one_click', value: 'express_one_click', weight: 100 }],
    },
    flagStateError: null,
    regressionMode: false,
    localMetrics: {
      realUser: { exposures: 2, conversions: 1, errors: 0 },
      simulated: { exposures: 0, conversions: 0, errors: 0 },
    },
    flagsmithResults: {
      payload: {
        metrics: [
          {
            variants: {
              control: { n: 54, sum: 11 },
              express_one_click: { n: 46, sum: 29 },
            },
          },
        ],
      },
    },
  };

  const ovMetrics = computeOverviewMetrics(mockLabCompleted, [], {
    filesScanned: 25,
    flags: [{ classification: 'ACTIVE_CODE_REFERENCE' }],
  });
  assert(ovMetrics.activeExperimentCount === '0', 'Completed experiment must report 0 running experiments');
  assert(ovMetrics.warehouseExposuresText === '100', `Expected warehouse exposures 100, got ${ovMetrics.warehouseExposuresText}`);
  assert(ovMetrics.warehouseExposuresSub.includes('Combined (real + sim)'), 'Subtext must disclose combined real+sim source');
  assert(ovMetrics.warehouseConversionsSub.includes('real 2 / sim 0 this session'), 'Must distinguish session attribution from warehouse totals');

  // Missing warehouse data must display '—', never invent numbers from local counts
  const ovMissing = computeOverviewMetrics(
    { ...mockLabCompleted, flagsmithResults: null },
    [],
    null,
  );
  assert(ovMissing.warehouseExposuresText === '—' && ovMissing.warehouseConversionsText === '—', 'Missing warehouse metrics must render placeholder "—", never local counts');
  console.log('PASS (Overview metrics distinguish warehouse totals, session attribution & missing state)');

  // 2. Verify Experiment Allocation formatting across all 4 states (never invents percentages)
  const alloc100 = formatExperimentAllocation(mockLabCompleted);
  assert(alloc100.includes('0% control') && alloc100.includes('100% express_one_click'), `Expected 100% rollout allocation, got: ${alloc100}`);

  const alloc50 = formatExperimentAllocation({
    flagState: {
      enabled: true,
      value: 'control',
      variants: [{ id: 2, key: 'express_one_click', value: 'express_one_click', weight: 50 }],
    },
    flagStateError: null,
  });
  assert(alloc50 === '50% control · 50% express_one_click', `Expected 50/50 split, got: ${alloc50}`);

  const allocDisabled = formatExperimentAllocation({
    flagState: { enabled: false, value: 'control', variants: [] },
    flagStateError: null,
  });
  assert(allocDisabled.includes('Disabled in Development'), `Expected disabled state, got: ${allocDisabled}`);

  const allocMissing = formatExperimentAllocation({ flagState: null, flagStateError: null });
  const allocApiErr = formatExperimentAllocation({ flagState: null, flagStateError: 'CLI timeout' });
  assert(allocMissing.includes('unavailable') && !allocMissing.includes('50%'), `Missing flagState must not invent 50%: ${allocMissing}`);
  assert(allocApiErr.includes('unavailable') && !allocApiErr.includes('50%'), `API error must not invent 50%: ${allocApiErr}`);

  const allocRunningRollout = formatExperimentAllocation({
    experiment: {
      id: 8,
      status: 'running',
      feature: {
        id: 1,
        name: 'checkout_experience',
        initial_value: 'control',
        multivariate_options: [{ id: 2, key: 'express_one_click', string_value: 'express_one_click' }],
      },
      experiment_rollout: {
        enabled: true,
        rollout_percentage: 100,
        feature_state_value: { type: 'string', value: 'control' },
        multivariate_feature_state_values: [{ multivariate_feature_option: 2, percentage_allocation: 50 }],
      },
    },
    flagState: {
      feature: 'checkout_experience',
      enabled: true,
      value: 'control',
      segment_overrides: 1,
      variants: [{ id: 2, key: 'express_one_click', value: 'express_one_click', weight: 0 }],
    },
    flagStateError: null,
  });
  assert(
    allocRunningRollout.includes('Experiment split: 50% control · 50% express_one_click') &&
      allocRunningRollout.includes('Env default: 100% control · 0% express_one_click'),
    `Running experiment rollout allocation mismatch: ${allocRunningRollout}`,
  );

  const allocSegmentOverrideFallback = formatExperimentAllocation({
    experiment: { id: 8, status: 'running' },
    flagState: {
      feature: 'checkout_experience',
      enabled: true,
      value: 'control',
      segment_overrides: 1,
      variants: [{ id: 2, key: 'express_one_click', value: 'express_one_click', weight: 0 }],
    },
    flagStateError: null,
  });
  assert(
    allocSegmentOverrideFallback.includes('experiment segment override active') &&
      !allocSegmentOverrideFallback.includes('50%'),
    `Missing experiment_rollout must not invent 50%: ${allocSegmentOverrideFallback}`,
  );
  console.log('PASS (Experiment allocation distinguishes experiment rollout split, env default & segment override fallback)');

  // 3. Verify Sidebar HTML contains static scope indicators (no decorative <select> controls) & accurate labels
  const indexHtml = fs.readFileSync(path.resolve(process.cwd(), 'apps/console/public/index.html'), 'utf8');
  assert(!indexHtml.includes('<select'), 'Sidebar must not contain non-functional <select> controls');
  assert(!indexHtml.includes('Simulated Exposures</div>'), 'Overview must not label combined warehouse totals as Simulated Exposures');
  assert(indexHtml.includes('Total Warehouse Exposures</div>'), 'Overview must label card Total Warehouse Exposures');
  assert(indexHtml.includes('id="exp-lifecycle-banner"'), 'Experiments must include explicit lifecycle notice banner');
  const navMatches = indexHtml.match(/class="nav-link[^"]*"\s+data-page="/g) ?? [];
  assert(navMatches.length === 8, `Expected exact 8-view navigation, found ${navMatches.length}`);
  const sectionMatches = indexHtml.match(/<section id="page-[^"]+"/g) ?? [];
  assert(sectionMatches.length === 8, `Expected 8 page sections, found ${sectionMatches.length}`);
  assert(!indexHtml.includes('id="page-documentation"'), 'Redundant standalone Documentation page should be consolidated');
  assert(indexHtml.includes('id="event-log-wrap" class="table-wrap compact-scroll mt-8" hidden'), 'Live event stream must start collapsed');
  assert(indexHtml.includes('Analyze in Release Agent'), 'Experiments must link cleanly to Release Agent');
  assert(indexHtml.includes('flagsmith eval checkout_experience'), 'Agent Skill must feature verified flagsmith eval CLI command');
  console.log('PASS (8-view navigation, collapsed event stream, Release Agent CTA & verified CLI showcase in HTML)');

  // 3b. Verify Overview hero result, pipeline, 7-gate FlagPilot checklist, 3-section copy & confidence formatting
  const hero = formatOverviewHeroResult(mockLabCompleted);
  assert(hero.expressRatePct === '63.0' && hero.expressFraction === '29/46', `Unexpected hero express rate: ${hero.expressRatePct}`);
  assert(hero.controlRatePct === '20.4' && hero.controlFraction === '11/54', `Unexpected hero control rate: ${hero.controlRatePct}`);
  assert(hero.totalExposures === 100 && hero.totalConversions === 40, 'Expected 100 exposures & 40 conversions');
  assert(hero.observationLabel === 'Higher observed conversion', 'Must use observed conversion label, never statistically significant');
  assert(hero.combinedTrafficDisclosure.includes('real_user and simulated'), 'Must disclose combined real_user + simulated warehouse data');
  assert(hero.bayesianDisclosure.includes('unavailable'), 'Must explicitly report Bayesian inference unavailable');

  const completedRec = getProposalRecommendationSummary({
    action: 'EXPERIMENT_COMPLETED',
    evidence: { experimentId: 7, chanceToWin: null },
  });
  assert(
    completedRec.headline === 'No new rollout recommended' &&
      completedRec.detail.includes('Bayesian inference is unavailable'),
    `Unexpected completed recommendation copy: ${JSON.stringify(completedRec)}`,
  );
  const pipeline = getOverviewPipelineSteps(mockLabCompleted, [], null, {
    config: { productionLocked: true },
  });
  assert(
    pipeline.length === 4 &&
      pipeline[0].statusText.includes('#7') &&
      pipeline[1].detail.includes('Bayesian inference unavailable') &&
      !pipeline[1].detail.includes('CI pending'),
    `Expected 4-stage pipeline with honest Bayesian inference disclosure, got: ${JSON.stringify(pipeline)}`,
  );

  const partialProposal = {
    action: 'HOLD_AND_COLLECT_DATA',
    confidence: null,
    evidence: {
      experimentStatus: 'running',
      controlExposures: 32,
      variantExposures: 18,
      chanceToWin: 0.85,
      bayesianLift: 0.2,
      localVariantErrors: 0,
      localErrorRate: 0,
      regressionMode: false,
    },
  };
  const gates = getFlagPilotGateChecks(partialProposal);
  assert(gates.length === 7, `Expected all 7 rollout gates, got ${gates.length}`);
  assert(gates[1].passed === true && gates[2].passed === false && gates[3].passed === false, '7-gate pass/hold states mismatch');
  assert(formatProposalConfidence(partialProposal) === 'Rule-Gated', 'Hold proposal must not invent confidence');
  assert(formatProposalConfidence({ confidence: 0.94 }) === 'Bayesian 94%', 'Bayesian confidence formatting mismatch');

  // Proposal status presentation: only actual mutating proposals show PENDING APPROVAL
  const stCompleted = getProposalStatusPresentation({ action: 'EXPERIMENT_COMPLETED', status: 'PENDING_APPROVAL', requiresHumanApproval: false });
  const stHold = getProposalStatusPresentation({ action: 'HOLD_AND_COLLECT_DATA', status: 'PENDING_APPROVAL', requiresHumanApproval: false });
  const stRolloutPending = getProposalStatusPresentation({ action: 'ROLLOUT_WINNER', status: 'PENDING_APPROVAL', requiresHumanApproval: true });
  const stExecuted = getProposalStatusPresentation({ action: 'ROLLOUT_WINNER', status: 'APPROVED_EXECUTED', requiresHumanApproval: true });
  const stRejected = getProposalStatusPresentation({ action: 'ROLLOUT_WINNER', status: 'REJECTED', requiresHumanApproval: true });
  assert(stCompleted.label === 'COMPLETED · READ ONLY', `Unexpected completed label: ${stCompleted.label}`);
  assert(stHold.label === 'HOLD · COLLECT DATA', `Unexpected hold label: ${stHold.label}`);
  assert(stRolloutPending.label === 'PENDING APPROVAL', `Unexpected rollout pending label: ${stRolloutPending.label}`);
  assert(stExecuted.label === 'APPROVED · EXECUTED', `Unexpected executed label: ${stExecuted.label}`);
  assert(stRejected.label === 'REJECTED', `Unexpected rejected label: ${stRejected.label}`);

  const ovWithCompletedProposal = computeOverviewMetrics(
    mockLabCompleted,
    [{ action: 'EXPERIMENT_COMPLETED', status: 'PENDING_APPROVAL', requiresHumanApproval: false }],
    null,
  );
  assert(ovWithCompletedProposal.pendingApprovalsText === '0', 'Non-mutating completed proposal must count as 0 pending approvals');
  console.log('PASS (Overview pipeline, 7-gate FlagPilot checklist, status labels & confidence formatting verified)');

  // 4. Verify all 5 Stale Flag Scanner classifications render with explicit non-automatic policy
  const classifications = [
    'HEALTHY_EXPERIMENT',
    'ACTIVE_CODE_REFERENCE',
    'PRODUCTION_DEPENDENCY',
    'CANDIDATE_CLEANUP',
    'NEEDS_REVIEW',
  ];
  for (const cls of classifications) {
    const meta = getScannerClassificationMeta(cls);
    assert(meta.label === cls && typeof meta.pillClass === 'string' && meta.cleanupPolicy.length > 0, `Invalid metadata for ${cls}`);
    if (cls === 'CANDIDATE_CLEANUP') {
      assert(meta.cleanupPolicy.includes('human approval required'), 'CANDIDATE_CLEANUP must state manual Dev cleanup + human approval');
    }
  }
  console.log('PASS (All 5 scanner classifications render with conservative policy text)');

  // 5. Verify Experiment lifecycle notice for completed / missing / running
  const noticeCompleted = getExperimentLifecycleNotice(mockLabCompleted);
  assert(noticeCompleted.visible && noticeCompleted.canStartClean && noticeCompleted.title.includes('#7'), 'Completed experiment must show explicit notice + Start Clean Experiment');
  const noticeRunning = getExperimentLifecycleNotice({
    experiment: { id: 8, name: 'Exp 8', status: 'running' },
  });
  assert(noticeRunning.visible === false, 'Running experiment should hide lifecycle notice');
  console.log('PASS (Experiment lifecycle banner states verified)');

  // 5b. Verify Health / Doctor separates completed experiment lifecycle from infrastructure health
  const doctorHealthyCompleted = classifyDoctorReport(
    {
      overall: 'degraded',
      checks: [
        { id: 'env_keys', label: 'Local .env', status: 'pass', detail: 'ok' },
        { id: 'flagsmith_http', label: 'Server', status: 'pass', detail: 'ok' },
        { id: 'flagsmith_cli', label: 'CLI', status: 'pass', detail: 'ok' },
        { id: 'postgres_warehouse', label: 'Warehouse', status: 'pass', detail: 'ok' },
        {
          id: 'experiment_readiness',
          label: 'checkout_experience Flag & Experiment',
          status: 'warn',
          detail: 'Flag enabled=true, keyed variants=express_one_click, active experiment=none running',
        },
        { id: 'production_lock', label: 'Prod Lock', status: 'pass', detail: 'locked' },
      ],
    },
    mockLabCompleted,
  );
  assert(
    doctorHealthyCompleted.infraStatus === 'healthy' &&
      doctorHealthyCompleted.overallLabel === 'INFRASTRUCTURE HEALTHY' &&
      doctorHealthyCompleted.experimentCheck?.badgeLabel === 'COMPLETED',
    `Completed experiment must not mark healthy infra DEGRADED: ${JSON.stringify(doctorHealthyCompleted)}`,
  );

  const doctorInfraWarn = classifyDoctorReport(
    {
      overall: 'degraded',
      checks: [
        { id: 'env_keys', label: 'Local .env', status: 'pass', detail: 'ok' },
        { id: 'postgres_warehouse', label: 'Warehouse', status: 'warn', detail: 'syncing' },
        { id: 'experiment_readiness', label: 'Exp', status: 'warn', detail: 'Flag enabled=true, keyed variants=none, active experiment=none running' },
      ],
    },
    mockLabCompleted,
  );
  assert(
    doctorInfraWarn.infraStatus === 'degraded' && doctorInfraWarn.overallLabel === 'INFRASTRUCTURE DEGRADED',
    'Genuine infrastructure warning must never be hidden',
  );
  console.log('PASS (Health / Doctor separates completed experiment state from real infrastructure warnings)');

  // 5c. Regression tests: simulation must NEVER silently create or start experiments
  const cfg = loadConfig();
  const makeMockSdk = (): { sdk: ExperimentLabSdkPort; counts: { evals: number; tracks: number; flushes: number } } => {
    const counts = { evals: 0, tracks: 0, flushes: 0 };
    const sdk: ExperimentLabSdkPort = {
      async getExperimentFlag(_feature, _id) {
        counts.evals += 1;
        return {
          enabled: true,
          value: counts.evals % 2 === 0 ? 'express_one_click' : 'control',
          variant: counts.evals % 2 === 0 ? 'express_one_click' : 'control',
          reason: 'SPLIT',
          experiment: { inExperiment: true, id: 8, name: 'Mock Running #8' },
        };
      },
      trackEvent() {
        counts.tracks += 1;
      },
      async flushEvents() {
        counts.flushes += 1;
      },
      async close() {},
    };
    return { sdk, counts };
  };

  // Case A: Completed Experiment #7 must reject simulation and NEVER create a new experiment
  let createCallsCompleted = 0;
  const mockAdminCompleted: ExperimentLabAdminPort = {
    async ensureCleanCheckoutExperiment() {
      createCallsCompleted += 1;
      throw new Error('SHOULD_NOT_CREATE_EXPERIMENT');
    },
    async listDevExperiments() {
      return [
        {
          id: 7,
          feature: { id: 1, name: 'checkout_experience' },
          name: 'FlagMart Checkout Experiment #7',
          hypothesis: 'test',
          status: 'completed',
          started_at: '2026-11-28T04:38:35Z',
          ended_at: '2026-11-28T09:00:00Z',
          rollout_decision: 'variant',
          rollout_variant: 2,
        },
      ];
    },
    async getDevExperiment(id) {
      return (await this.listDevExperiments()).find((e) => e.id === id)!;
    },
    async getDevExperimentResults() {
      return null;
    },
    async refreshDevExperiment() {
      throw new Error('SHOULD_NOT_REFRESH_COMPLETED_EXPERIMENT');
    },
    async getDevFlagViaCli() {
      return {
        feature: 'checkout_experience',
        type: 'multivariate',
        description: null,
        enabled: true,
        value: 'control',
        segment_overrides: 0,
        identity_overrides: 0,
        variants: [{ id: 2, value: 'express_one_click', weight: 100, key: 'express_one_click' }],
      };
    },
  };
  const { sdk: sdkCompleted, counts: countsCompleted } = makeMockSdk();
  const labCompleted = new ExperimentLabService(cfg, { admin: mockAdminCompleted, sdk: sdkCompleted });
  let completedRejected = false;
  try {
    await labCompleted.runTrafficSimulation(10);
  } catch (err) {
    completedRejected = err instanceof Error && err.message.includes('NO_RUNNING_EXPERIMENT') && err.message.includes('completed');
  }
  assert(completedRejected, 'Simulation with only completed experiment must throw NO_RUNNING_EXPERIMENT');
  assert(createCallsCompleted === 0 && countsCompleted.evals === 0 && countsCompleted.tracks === 0, 'Completed experiment simulation must not create experiment or send SDK traffic');

  // Refresh results with completed experiment must not create or mutate
  await labCompleted.refreshFlagsmithResults();
  assert(createCallsCompleted === 0, 'Refreshing results on completed experiment must not create an experiment');

  // Case B: Zero experiments or unstarted ('created') experiment must reject simulation
  const makeNoRunningAdmin = (exps: Awaited<ReturnType<ExperimentLabAdminPort['listDevExperiments']>>): {
    admin: ExperimentLabAdminPort;
    getCreateCalls: () => number;
  } => {
    let createCalls = 0;
    return {
      getCreateCalls: () => createCalls,
      admin: {
        ...mockAdminCompleted,
        async ensureCleanCheckoutExperiment() {
          createCalls += 1;
          throw new Error('SHOULD_NOT_CREATE_EXPERIMENT');
        },
        async listDevExperiments() {
          return exps;
        },
      },
    };
  };

  for (const [label, exps] of [
    ['empty list', []],
    [
      'created (unstarted) experiment',
      [
        {
          id: 9,
          feature: { id: 1, name: 'checkout_experience' },
          name: 'Unstarted Exp #9',
          hypothesis: null,
          status: 'created',
          started_at: null,
          ended_at: null,
          rollout_decision: null,
          rollout_variant: null,
        },
      ],
    ],
  ] as const) {
    const { admin, getCreateCalls } = makeNoRunningAdmin([...exps]);
    const labNone = new ExperimentLabService(cfg, { admin, sdk: makeMockSdk().sdk });
    let rejected = false;
    try {
      await labNone.runTrafficSimulation(10);
    } catch (err) {
      rejected = err instanceof Error && err.message.includes('NO_RUNNING_EXPERIMENT');
    }
    assert(rejected && getCreateCalls() === 0, `Simulation with ${label} must reject cleanly without creating experiment`);
  }

  // Case C: Explicitly running Experiment #8 runs simulation against #8 without creating another
  let createCallsRunning = 0;
  let refreshedIds: number[] = [];
  const mockAdminRunning: ExperimentLabAdminPort = {
    ...mockAdminCompleted,
    async ensureCleanCheckoutExperiment() {
      createCallsRunning += 1;
      throw new Error('SHOULD_NOT_CREATE_WHEN_RUNNING');
    },
    async listDevExperiments() {
      return [
        {
          id: 8,
          feature: { id: 1, name: 'checkout_experience' },
          name: 'FlagMart Checkout Experiment #8',
          hypothesis: 'test',
          status: 'running',
          started_at: '2026-11-28T16:57:29Z',
          ended_at: null,
          rollout_decision: null,
          rollout_variant: null,
        },
        {
          id: 7,
          feature: { id: 1, name: 'checkout_experience' },
          name: 'FlagMart Checkout Experiment #7',
          hypothesis: 'test',
          status: 'completed',
          started_at: '2026-11-28T04:38:35Z',
          ended_at: '2026-11-28T09:00:00Z',
          rollout_decision: 'variant',
          rollout_variant: 2,
        },
      ];
    },
    async refreshDevExperiment(id) {
      refreshedIds.push(id);
    },
    async getDevExperimentResults() {
      return { as_of: new Date().toISOString(), last_error_at: null, refresh_requested_at: null, is_final: false, payload: null };
    },
  };
  const { sdk: sdkRunning, counts: countsRunning } = makeMockSdk();
  const labRunning = new ExperimentLabService(cfg, { admin: mockAdminRunning, sdk: sdkRunning });
  const simRes = await labRunning.runTrafficSimulation(4);
  assert(
    simRes.experimentId === 8 &&
      simRes.simulatedUsers === 4 &&
      createCallsRunning === 0 &&
      countsRunning.evals === 4 &&
      countsRunning.flushes >= 1 &&
      refreshedIds.length === 1 &&
      refreshedIds[0] === 8,
    `Explicit running simulation failed invariants: ${JSON.stringify({ simRes, createCallsRunning, countsRunning, refreshedIds })}`,
  );

  // Presenter control state matches completed / missing / running guards
  assert(!getSimulationControlState(mockLabCompleted).canSimulate, 'Simulation UI control must disable for completed experiment');
  assert(!getSimulationControlState({ experiment: null }).canSimulate, 'Simulation UI control must disable when no experiment exists');
  assert(getSimulationControlState({ experiment: { id: 8, status: 'running' } }).canSimulate, 'Simulation UI control must enable for running experiment');

  // Case D: HTTP POST /api/experiment-lab/simulate returns HTTP 409 when only completed Experiment #7 exists
  const { app: blockedHttpApp } = createConsoleApp(cfg, { experimentLab: labCompleted });
  const blockedSrv = await new Promise<Server>((resolve) => {
    const s = blockedHttpApp.listen(0, () => resolve(s));
  });
  try {
    const blockedUrl = `http://127.0.0.1:${(blockedSrv.address() as AddressInfo).port}`;
    const simHttpRes = await fetch(`${blockedUrl}/api/experiment-lab/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ count: 10 }),
    });
    const simHttpJson = (await simHttpRes.json()) as { ok: boolean; error?: string };
    assert(
      simHttpRes.status === 409 && !simHttpJson.ok && Boolean(simHttpJson.error?.includes('NO_RUNNING_EXPERIMENT')),
      `Expected HTTP 409 NO_RUNNING_EXPERIMENT from /api/experiment-lab/simulate, got ${simHttpRes.status} ${JSON.stringify(simHttpJson)}`,
    );
    assert(createCallsCompleted === 0, 'POST /api/experiment-lab/simulate must never call ensureCleanCheckoutExperiment');
  } finally {
    await new Promise<void>((resolve) => blockedSrv.close(() => resolve()));
  }
  console.log('PASS (Regression guards: service & POST /api/experiment-lab/simulate reject non-running states without creating experiments)');

  // 6. Verify live read-only /api/experiment-lab/state preserves existing Flagsmith experiments without mutation
  const { app, experimentLab } = createConsoleApp(cfg);
  const srv = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  try {
    const stateRes = await fetch(`${baseUrl}/api/experiment-lab/state`);
    const stateJson = (await stateRes.json()) as {
      ok: boolean;
      state: {
        experiment: { id: number; status: string; experiment_rollout?: unknown } | null;
        flagState: { feature: string; variants?: Array<{ key: string | null; weight: number }> } | null;
      };
    };
    assert(stateRes.status === 200 && stateJson.ok, 'GET /api/experiment-lab/state failed');
    assert(stateJson.state.flagState?.feature === 'checkout_experience', 'Expected live flagState on /api/experiment-lab/state');

    const adminReadOnly = new FlagsmithAdminClient(cfg);
    const devExperiments = await adminReadOnly.listDevExperiments();
    const exp7Live = devExperiments.find((e) => e.id === 7);
    const exp8Live = devExperiments.find((e) => e.id === 8);
    assert(exp7Live?.status === 'completed' && exp7Live.rollout_variant === 2, 'Expected preserved Experiment #7 completed');
    assert(exp8Live?.status === 'running', 'Expected preserved Experiment #8 running');
    assert(stateJson.state.experiment?.id === 8 && stateJson.state.experiment?.status === 'running', `Expected active Experiment #8 running, got #${stateJson.state.experiment?.id}`);

    const liveAlloc = formatExperimentAllocation(stateJson.state);
    assert(
      liveAlloc.includes('Experiment split: 50% control · 50% express_one_click') &&
        liveAlloc.includes('Env default: 100% control · 0% express_one_click'),
      `Expected live experiment split + env default distinction, got: ${liveAlloc}`,
    );

    const presentersAsset = await fetch(`${baseUrl}/presenters.js`);
    assert(presentersAsset.status === 200, 'Static /presenters.js failed to serve');
    console.log('PASS (Live read-only /api/experiment-lab/state preserves #7 & #8 and formats split):', liveAlloc);
  } finally {
    await experimentLab.close();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
