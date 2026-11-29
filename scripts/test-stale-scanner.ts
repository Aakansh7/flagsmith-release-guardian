import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliFlagSummary, ExperimentSummary, loadConfig } from '@release-guardian/shared';
import { scanCodebaseFlags, ScannerDataSource, selectNewestExperimentForFlag } from '@release-guardian/devkit';

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    throw new Error(`SCANNER_TEST_FAILED: ${msg}`);
  }
}

function makeCliFlag(feature: string, overrides: Partial<CliFlagSummary> = {}): CliFlagSummary {
  return {
    feature,
    type: 'multivariate',
    description: null,
    enabled: false,
    value: 'control',
    segment_overrides: 0,
    identity_overrides: 0,
    variants: [],
    ...overrides,
  };
}

function makeWorkspace(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-scanner-test-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

async function run() {
  const cfg = loadConfig();

  // 1. Production-enabled flag CANNOT be CANDIDATE_CLEANUP even with 0 code refs & completed exp
  {
    const ws = makeWorkspace({ 'apps/web/index.ts': 'export const ok = true;\n' });
    try {
      const source: ScannerDataSource = {
        listDevFlags: async () => [makeCliFlag('prod_only_flag', { enabled: false })],
        listProdFlags: async () => [makeCliFlag('prod_only_flag', { enabled: true })],
        listDevExperiments: async () => [
          {
            id: 5,
            feature: 10,
            name: 'Completed Exp',
            hypothesis: null,
            status: 'completed',
            started_at: '2026-01-01T00:00:00Z',
            ended_at: '2026-01-02T00:00:00Z',
            rollout_decision: 'variant',
            rollout_variant: 2,
          },
        ],
        listProjectFeatures: async () => [{ id: 10, name: 'prod_only_flag' }],
      };
      const res = await scanCodebaseFlags(ws, cfg, source);
      const report = res.flags.find((f) => f.flagName === 'prod_only_flag');
      assert(report?.classification === 'PRODUCTION_DEPENDENCY', `Expected PRODUCTION_DEPENDENCY, got ${report?.classification}`);
      assert(report?.safeToCleanupInDev === false, 'Production-enabled flag must never be safeToCleanupInDev');
      console.log('PASS (Production-enabled flag -> PRODUCTION_DEPENDENCY, cannot be CANDIDATE_CLEANUP)');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }

  // 2. Production lookup failure CANNOT be CANDIDATE_CLEANUP -> NEEDS_REVIEW
  {
    const ws = makeWorkspace({ 'apps/web/index.ts': 'export const ok = true;\n' });
    try {
      const source: ScannerDataSource = {
        listDevFlags: async () => [makeCliFlag('unused_flag', { enabled: false })],
        listProdFlags: async () => {
          throw new Error('Production CLI unreachable');
        },
        listDevExperiments: async () => [],
        listProjectFeatures: async () => [{ id: 11, name: 'unused_flag' }],
      };
      const res = await scanCodebaseFlags(ws, cfg, source);
      const report = res.flags.find((f) => f.flagName === 'unused_flag');
      assert(res.environmentStatus.productionLookupOk === false, 'Expected productionLookupOk=false');
      assert(report?.classification === 'NEEDS_REVIEW', `Expected NEEDS_REVIEW on Prod lookup failure, got ${report?.classification}`);
      assert(report?.safeToCleanupInDev === false, 'Lookup failure must block cleanup');
      console.log('PASS (Production lookup failure -> NEEDS_REVIEW, cannot be CANDIDATE_CLEANUP)');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }

  // 3. Active code reference prevents cleanup (string literal + constant resolution)
  {
    const ws = makeWorkspace({
      'packages/sdk-consumer/app.ts': [
        "const CHECKOUT_FLAG = 'checkout_const_flag';",
        'export async function check(sdk: any) {',
        '  return sdk.getFlag(CHECKOUT_FLAG);',
        '}',
      ].join('\n'),
    });
    try {
      const source: ScannerDataSource = {
        listDevFlags: async () => [makeCliFlag('checkout_const_flag', { enabled: false })],
        listProdFlags: async () => [makeCliFlag('checkout_const_flag', { enabled: false })],
        listDevExperiments: async () => [],
        listProjectFeatures: async () => [],
      };
      const res = await scanCodebaseFlags(ws, cfg, source);
      const report = res.flags.find((f) => f.flagName === 'checkout_const_flag');
      assert(report?.classification === 'ACTIVE_CODE_REFERENCE', `Expected ACTIVE_CODE_REFERENCE, got ${report?.classification}`);
      assert(report?.referenceCount === 1 && report.references[0].resolution === 'local_constant', 'Expected resolved local_constant reference');
      assert(report?.safeToCleanupInDev === false, 'Active code reference must block cleanup');
      console.log('PASS (active constant code reference -> ACTIVE_CODE_REFERENCE, blocks cleanup)');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }

  // 4. Active experiment prevents cleanup -> HEALTHY_EXPERIMENT
  {
    const ws = makeWorkspace({ 'apps/web/index.ts': 'export const x = 1;\n' });
    try {
      const source: ScannerDataSource = {
        listDevFlags: async () => [makeCliFlag('running_exp_flag', { enabled: true })],
        listProdFlags: async () => [makeCliFlag('running_exp_flag', { enabled: false })],
        listDevExperiments: async () => [
          {
            id: 9,
            feature: 42,
            name: 'Running Exp',
            hypothesis: null,
            status: 'running',
            started_at: '2026-02-01T00:00:00Z',
            ended_at: null,
            rollout_decision: null,
            rollout_variant: null,
          },
        ],
        listProjectFeatures: async () => [{ id: 42, name: 'running_exp_flag' }],
      };
      const res = await scanCodebaseFlags(ws, cfg, source);
      const report = res.flags.find((f) => f.flagName === 'running_exp_flag');
      assert(report?.classification === 'HEALTHY_EXPERIMENT', `Expected HEALTHY_EXPERIMENT, got ${report?.classification}`);
      assert(report?.safeToCleanupInDev === false, 'Active experiment must block cleanup');
      console.log('PASS (active experiment -> HEALTHY_EXPERIMENT, prevents cleanup)');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }

  // 5. Completed experiment alone does NOT permit cleanup when code/Prod dependency exists (vs clean candidate only when 0 refs & no Prod dependency)
  {
    const ws = makeWorkspace({
      'apps/storefront/checkout.ts': "sdk.getExperimentFlag('comp_with_ref', 'user1');\n",
    });
    try {
      const source: ScannerDataSource = {
        listDevFlags: async () => [
          makeCliFlag('comp_with_ref', { enabled: true }),
          makeCliFlag('comp_prod_dep', { enabled: false }),
          makeCliFlag('comp_truly_unused', { enabled: false }),
        ],
        listProdFlags: async () => [
          makeCliFlag('comp_with_ref', { enabled: false }),
          makeCliFlag('comp_prod_dep', { enabled: true }),
          makeCliFlag('comp_truly_unused', { enabled: false }),
        ],
        listDevExperiments: async () => [
          { id: 1, feature: 1, name: 'E1', hypothesis: null, status: 'completed', started_at: null, ended_at: null, rollout_decision: 'variant', rollout_variant: 2 },
          { id: 2, feature: 2, name: 'E2', hypothesis: null, status: 'completed', started_at: null, ended_at: null, rollout_decision: 'variant', rollout_variant: 3 },
          { id: 3, feature: 3, name: 'E3', hypothesis: null, status: 'completed', started_at: null, ended_at: null, rollout_decision: 'control', rollout_variant: null },
        ],
        listProjectFeatures: async () => [
          { id: 1, name: 'comp_with_ref' },
          { id: 2, name: 'comp_prod_dep' },
          { id: 3, name: 'comp_truly_unused' },
        ],
      };
      const res = await scanCodebaseFlags(ws, cfg, source);
      const r1 = res.flags.find((f) => f.flagName === 'comp_with_ref');
      const r2 = res.flags.find((f) => f.flagName === 'comp_prod_dep');
      const r3 = res.flags.find((f) => f.flagName === 'comp_truly_unused');
      assert(r1?.classification === 'ACTIVE_CODE_REFERENCE', 'Completed exp with code ref must stay ACTIVE_CODE_REFERENCE');
      assert(r2?.classification === 'PRODUCTION_DEPENDENCY', 'Completed exp with Prod enabled must stay PRODUCTION_DEPENDENCY');
      assert(r3?.classification === 'CANDIDATE_CLEANUP', 'Flag with 0 refs, no active exp, and no Prod dep may be CANDIDATE_CLEANUP');
      console.log('PASS (completed experiment alone never permits cleanup when code or Prod dependency exists)');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }

  // 6 & 7. Numeric and expanded feature IDs handled + newest matching experiment selected regardless of order
  {
    const exps: ExperimentSummary[] = [
      { id: 2, feature: 77, name: 'Oldest Numeric', hypothesis: null, status: 'completed', started_at: '2026-01-01T00:00:00Z', ended_at: null, rollout_decision: null, rollout_variant: null },
      { id: 14, feature: { id: 77, name: 'my_feature' }, name: 'Newest Expanded', hypothesis: null, status: 'completed', started_at: '2026-03-01T00:00:00Z', ended_at: null, rollout_decision: 'variant', rollout_variant: 9 },
      { id: 8, feature: { id: 77, name: 'my_feature' }, name: 'Middle Expanded', hypothesis: null, status: 'completed', started_at: '2026-02-01T00:00:00Z', ended_at: null, rollout_decision: null, rollout_variant: null },
    ];
    const pickedFromExpandedAndNumeric = selectNewestExperimentForFlag(exps, 'my_feature', 77);
    assert(pickedFromExpandedAndNumeric?.id === 14, `Expected newest exp id=14, got ${pickedFromExpandedAndNumeric?.id}`);

    const numericOnly: ExperimentSummary[] = [
      { id: 3, feature: 88, name: 'Old', hypothesis: null, status: 'completed', started_at: null, ended_at: null, rollout_decision: null, rollout_variant: null },
      { id: 9, feature: 88, name: 'Newest', hypothesis: null, status: 'running', started_at: null, ended_at: null, rollout_decision: null, rollout_variant: null },
    ];
    const pickedNumeric = selectNewestExperimentForFlag(numericOnly, 'numeric_feat', 88);
    assert(pickedNumeric?.id === 9 && pickedNumeric.status === 'running', `Expected numeric exp id=9, got ${pickedNumeric?.id}`);
    console.log('PASS (numeric & expanded feature IDs handled + newest experiment selected deterministically)');
  }

  // 8. scripts/ references are detected
  {
    const ws = makeWorkspace({
      'scripts/smoke.ts': "async function run(sdk: any) { return sdk.isFeatureEnabled('script_only_flag'); }\n",
    });
    try {
      const source: ScannerDataSource = {
        listDevFlags: async () => [makeCliFlag('script_only_flag', { enabled: false })],
        listProdFlags: async () => [makeCliFlag('script_only_flag', { enabled: false })],
        listDevExperiments: async () => [],
        listProjectFeatures: async () => [],
      };
      const res = await scanCodebaseFlags(ws, cfg, source);
      const report = res.flags.find((f) => f.flagName === 'script_only_flag');
      assert(report?.classification === 'ACTIVE_CODE_REFERENCE', `Expected scripts/ ref to block cleanup, got ${report?.classification}`);
      assert(report?.references[0]?.file === 'scripts/smoke.ts', 'Expected scripts/smoke.ts in references');
      console.log('PASS (scripts/ references detected and prevent cleanup)');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }

  // 9. Unknown dynamic references are reported as NEEDS_REVIEW (never safe to cleanup)
  {
    const ws = makeWorkspace({
      'apps/web/dynamic.ts': 'export function evalDynamic(sdk: any, dynamicKey: string) { return sdk.getFlag(dynamicKey); }\n',
    });
    try {
      const source: ScannerDataSource = {
        listDevFlags: async () => [makeCliFlag('maybe_dynamic_flag', { enabled: false })],
        listProdFlags: async () => [makeCliFlag('maybe_dynamic_flag', { enabled: false })],
        listDevExperiments: async () => [],
        listProjectFeatures: async () => [],
      };
      const res = await scanCodebaseFlags(ws, cfg, source);
      const report = res.flags.find((f) => f.flagName === 'maybe_dynamic_flag');
      assert(res.dynamicReferences.length === 1, `Expected 1 dynamic reference, got ${res.dynamicReferences.length}`);
      assert(report?.classification === 'NEEDS_REVIEW', `Expected NEEDS_REVIEW due to dynamic SDK call, got ${report?.classification}`);
      assert(report?.safeToCleanupInDev === false, 'Dynamic ambiguity must block CANDIDATE_CLEANUP');
      console.log('PASS (unknown dynamic references -> NEEDS_REVIEW)');
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }

  // 10. Live read-only repo scan check against Flagsmith (zero mutations)
  const liveScan = await scanCodebaseFlags(process.cwd(), cfg);
  assert(liveScan.scannedRoots.includes('scripts'), 'Live scan must include scripts/ root');
  assert(liveScan.environmentStatus.productionLookupOk === true, 'Live Production read-only lookup must succeed');
  const checkoutReport = liveScan.flags.find((f) => f.flagName === 'checkout_experience');
  assert(
    checkoutReport?.classification === 'ACTIVE_CODE_REFERENCE',
    `Live checkout_experience must NOT be CANDIDATE_CLEANUP, got ${checkoutReport?.classification}`,
  );
  assert(checkoutReport?.safeToCleanupInDev === false, 'Live checkout_experience must not be safe to clean up');
  assert(checkoutReport?.enabledInProd === true, 'Expected Production checkout_experience enabled=true');
  console.log('PASS (live read-only scan):', {
    filesScanned: liveScan.filesScanned,
    scannedRoots: liveScan.scannedRoots,
    checkoutClassification: checkoutReport?.classification,
    referenceCount: checkoutReport?.referenceCount,
    experimentId: checkoutReport?.experimentId,
    experimentStatus: checkoutReport?.experimentStatus,
    enabledInProd: checkoutReport?.enabledInProd,
    safeToCleanupInDev: checkoutReport?.safeToCleanupInDev,
  });
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
