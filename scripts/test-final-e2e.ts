import { spawn } from 'node:child_process';
import { FlagsmithAdminClient, loadConfig } from '@release-guardian/shared';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`E2E_ASSERT_FAILED: ${msg}`);
}

async function waitForServer(baseUrl: string, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${baseUrl}/api/status`);
      if (r.ok) return;
    } catch {
      // retry until listening
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Console server did not become ready within ${timeoutMs}ms`);
}

async function reqJson<T>(url: string, init: RequestInit = {}): Promise<{ status: number; data: T & { ok?: boolean; error?: string } }> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
    ...init,
  });
  const data = (await res.json()) as T & { ok?: boolean; error?: string };
  return { status: res.status, data };
}

async function main() {
  const cfg = loadConfig();
  const baseUrl = `http://127.0.0.1:${cfg.consolePort}`;

  // Clean restart test using documented `npm run console`
  const child = spawn('cmd.exe', ['/c', 'npm', 'run', 'console'], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  child.stdout?.on('data', (d) => {
    stdoutBuf += d.toString();
  });
  child.stderr?.on('data', (d) => {
    stderrBuf += d.toString();
  });

  try {
    await waitForServer(baseUrl);
    console.log('1. Clean `npm run console` startup verified at', baseUrl);

    // 2. Verify static assets & /api/status
    for (const p of ['/', '/styles.css', '/app.js']) {
      const r = await fetch(`${baseUrl}${p}`);
      assert(r.status === 200, `Static asset ${p} returned ${r.status}`);
    }
    const statusRes = await reqJson<{ flagsmithHealth: { ok: boolean }; environments: Array<{ name: string; isProductionLocked: boolean }> }>(
      `${baseUrl}/api/status`,
    );
    assert(statusRes.status === 200 && statusRes.data.flagsmithHealth.ok, '/api/status failed');
    console.log('2. Static assets + /api/status verified:', statusRes.data.environments);

    // 3. Verify ExperimentLab routes (ensure-ready, evaluate, convert, simulate, refresh-results)
    const readyRes = await reqJson<{ experiment: { id: number; status: string } }>(
      `${baseUrl}/api/experiment-lab/ensure-ready`,
      { method: 'POST', body: JSON.stringify({ forceFresh: true }) },
    );
    assert(readyRes.status === 200 && readyRes.data.experiment.status === 'running', 'ensure-ready failed');

    const evalRes = await reqJson<{ evaluation: { variant: string; userId: string } }>(
      `${baseUrl}/api/experiment-lab/evaluate`,
      { method: 'POST', body: JSON.stringify({ userId: 'final_real_user_01' }) },
    );
    assert(evalRes.status === 200, 'evaluate failed');

    const convRes = await reqJson<{ state: { localMetrics: { realUser: { conversions: number } } } }>(
      `${baseUrl}/api/experiment-lab/convert`,
      {
        method: 'POST',
        body: JSON.stringify({
          userId: 'final_real_user_01',
          variant: evalRes.data.evaluation.variant,
          orderValue: 79,
        }),
      },
    );
    assert(convRes.status === 200 && convRes.data.state.localMetrics.realUser.conversions === 1, 'convert failed');

    // Regression spike -> FlagPilot blocking -> Development execution
    await reqJson(`${baseUrl}/api/experiment-lab/regression`, { method: 'POST', body: JSON.stringify({ enabled: true }) });
    const simErrRes = await reqJson<{ state: { localMetrics: { simulated: { errors: number } } } }>(
      `${baseUrl}/api/experiment-lab/simulate`,
      { method: 'POST', body: JSON.stringify({ count: 24 }) },
    );
    assert(simErrRes.status === 200 && simErrRes.data.state.localMetrics.simulated.errors > 0, 'regression sim failed');

    // FlagPilot analyze -> reject -> analyze -> block unapproved -> approve in Development
    const prop1Res = await reqJson<{ proposal: { id: string; action: string } }>(
      `${baseUrl}/api/flag-pilot/analyze`,
      { method: 'POST' },
    );
    assert(prop1Res.status === 200 && prop1Res.data.proposal.action === 'ROLLBACK_TO_CONTROL', `Expected ROLLBACK_TO_CONTROL, got ${prop1Res.data.proposal?.action}`);

    const rejectRes = await reqJson<{ proposal: { status: string } }>(
      `${baseUrl}/api/flag-pilot/proposals/${prop1Res.data.proposal.id}/reject`,
      { method: 'POST', body: JSON.stringify({ reason: 'E2E reject path check' }) },
    );
    assert(rejectRes.status === 200 && rejectRes.data.proposal.status === 'REJECTED', 'reject failed');

    const prop2Res = await reqJson<{ proposal: { id: string } }>(
      `${baseUrl}/api/flag-pilot/analyze`,
      { method: 'POST' },
    );
    const blockedRes = await reqJson(
      `${baseUrl}/api/flag-pilot/proposals/${prop2Res.data.proposal.id}/approve`,
      { method: 'POST', body: JSON.stringify({ approvedByHuman: false }) },
    );
    assert(blockedRes.status === 400 && String(blockedRes.data.error).includes('HUMAN_APPROVAL_REQUIRED'), 'Unapproved execution was not blocked');

    const approvedRes = await reqJson<{ proposal: { status: string; executionResult?: { detail: string } } }>(
      `${baseUrl}/api/flag-pilot/proposals/${prop2Res.data.proposal.id}/approve`,
      { method: 'POST', body: JSON.stringify({ approvedByHuman: true, note: 'E2E approved rollback' }) },
    );
    assert(approvedRes.status === 200 && approvedRes.data.proposal.status === 'APPROVED_EXECUTED', 'Approved Development rollback failed');
    console.log('3. ExperimentLab + FlagPilot block/reject/approve verified:', approvedRes.data.proposal.executionResult?.detail);

    // 4. Verify DevKit routes (doctor, scan, webhook, audit-feed including FlagPilot decision)
    const [doctorRes, scanRes, whRes] = await Promise.all([
      reqJson<{ report: { overall: string } }>(`${baseUrl}/api/devkit/doctor`),
      reqJson<{ scan: { flags: unknown[] } }>(`${baseUrl}/api/devkit/scan`),
      reqJson<{ received: { eventType: string } }>(`${baseUrl}/api/devkit/webhooks/flagsmith`, {
        method: 'POST',
        body: JSON.stringify({
          event_type: 'FLAG_UPDATED',
          data: {
            new_state: { enabled: true, feature_state_value: 'control', feature: { name: 'checkout_experience' } },
            environment: { name: 'Development' },
            changed_by: 'e2e_test',
          },
        }),
      }),
    ]);
    assert(
      doctorRes.status === 200 && (doctorRes.data.report.overall === 'healthy' || doctorRes.data.report.overall === 'degraded'),
      `DevKit doctor failed: ${doctorRes.data.report?.overall}`,
    );
    assert(scanRes.status === 200 && scanRes.data.scan.flags.length > 0, 'DevKit scan failed');
    assert(whRes.status === 202, 'DevKit webhook failed');

    const auditFeedRes = await reqJson<{ feed: { webhooksReceivedCount: number } }>(`${baseUrl}/api/devkit/audit-feed`);
    assert(auditFeedRes.status === 200 && auditFeedRes.data.feed.webhooksReceivedCount >= 3, 'Expected >=3 audit-feed items (reject + approve + webhook)');
    console.log('4. DevKit doctor/scan/webhook/audit-feed verified; webhooksReceivedCount:', auditFeedRes.data.feed.webhooksReceivedCount);

    // 5. Reset to healthy running experiment with 100 sessions so demo starts cleanly with Bayesian stats
    await reqJson(`${baseUrl}/api/experiment-lab/regression`, { method: 'POST', body: JSON.stringify({ enabled: false }) });
    await reqJson(`${baseUrl}/api/experiment-lab/ensure-ready`, { method: 'POST', body: JSON.stringify({ forceFresh: true }) });
    const simClean = await reqJson<{ state: { experiment: { id: number; status: string }; flagsmithResults: { payload?: { metrics?: Array<{ inference?: Record<string, unknown> }> } } } }>(
      `${baseUrl}/api/experiment-lab/simulate`,
      { method: 'POST', body: JSON.stringify({ count: 100 }) },
    );
    await reqJson(`${baseUrl}/api/experiment-lab/refresh-results`, { method: 'POST' });
    const stateFinal = await reqJson<{ state: { experiment: { id: number; status: string }; flagsmithResults: unknown } }>(
      `${baseUrl}/api/experiment-lab/state`,
    );
    const doctorHealthy = await reqJson<{ report: { overall: string } }>(`${baseUrl}/api/devkit/doctor`);
    assert(doctorHealthy.status === 200 && doctorHealthy.data.report.overall === 'healthy', `Expected healthy doctor with active experiment, got ${doctorHealthy.data.report?.overall}`);
    console.log('5. Clean demo experiment ready & doctor healthy:', {
      experiment: stateFinal.data.state.experiment,
      inference: (simClean.data.state.flagsmithResults?.payload?.metrics?.[0]?.inference) ?? null,
    });

    // 6. Verify Production remains completely untouched
    const admin = new FlagsmithAdminClient(cfg);
    const prodExps = await admin.request<{ count: number }>(`environments/${cfg.prodEnvironmentKey}/experiments/`);
    const prodWh = await admin.request<unknown[]>(`environments/${cfg.prodEnvironmentKey}/warehouse-connections/`);
    assert(prodExps.count === 0 && Array.isArray(prodWh) && prodWh.length === 0, 'Production state unexpectedly changed!');
    console.log('6. Production verified untouched (0 experiments, 0 warehouses).');
  } finally {
    // Cleanly terminate `npm run console` child process tree on Windows
    if (child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    }
    if (stderrBuf.trim()) {
      console.log('Console stderr summary:', stderrBuf.trim().slice(0, 300));
    }
    void stdoutBuf;
  }
}

main().catch((err) => {
  console.error('FINAL_E2E_FAILED:', err);
  process.exit(1);
});
